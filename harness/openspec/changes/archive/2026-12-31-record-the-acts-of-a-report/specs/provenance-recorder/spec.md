## ADDED Requirements

### Requirement: The log has each act of a report

On a host with a log, each act of a report session MUST be an entry with the person, the model, and the call. The entry of a derived table has the name of the table in place of the call, and the entry of its script names the call and the same table. The acts are: a block that came, changed, moved, or went away, a title, a derived table, a preview, and a recorded version. One add or one removal of a section MUST have one entry for the section and one for each block in it. The entry of a block has its id and its kind, and no content of the block. After a change it has the new kind, and for a removal the kind that the block had.

The harness MUST keep the entry in the transaction that writes the act. An act that is refused, that meets a conflict, or that rolls back MUST have no entry. When the database cannot keep the entry, the act MUST NOT stand, and the agent gets an error. A second run of a call MUST NOT add an entry.

The view that a record saves for the person has no entry of its own, because the version has its entry. On a host with no log, the log MUST add no transaction to an act, and each call has the same result.

#### Scenario: A section with two blocks

- **WHEN** a script of the report agent adds a section with a text and a chart
- **THEN** the log has three entries, one for each block, with the id of the nested call

#### Scenario: A section that goes away

- **WHEN** a script of the report agent removes a section with two texts
- **THEN** the log has three entries, one for each block that went away, with the kind that the block had

#### Scenario: A block that is not there

- **WHEN** the agent removes a block that the draft does not hold
- **THEN** the log has no entry

#### Scenario: Two turns change one draft

- **WHEN** another turn changed the draft after the call read it
- **THEN** the call is refused, and the log has no entry for it

#### Scenario: A derived table

- **WHEN** a script reads a pinned table and writes `by_group.csv` for the report
- **THEN** the log has an entry with the path and the digest of the table, the digest of the script, and the path and the digest of each source

#### Scenario: A preview that does not save

- **WHEN** the draft changes while a preview runs, thus the view does not save
- **THEN** the log has no entry for the preview

#### Scenario: A version that replaces another one

- **WHEN** the agent records a version, changes the report, and records it again
- **THEN** the log has two entries with one version, and only the second one says that it replaced a version

#### Scenario: The process stops after a version

- **WHEN** the process stops after the first version landed, and the call runs again
- **THEN** the log has one entry for the version, and it does not say that it replaced one

#### Scenario: The log cannot keep the entry

- **WHEN** the table of the facts does not answer while a script adds a block
- **THEN** the draft does not hold the block, and the script gets a refusal

#### Scenario: A host that leaves texts out

- **WHEN** the agent sets the title of a report on a host whose filter leaves out each text
- **THEN** the log has the entry, and no title in it

## MODIFIED Requirements

### Requirement: The log has what an agent outside a step read

On a host with a log, each file whose content a tool gave to an agent outside a step MUST be in the log, with the turn, the call, the person, and the model. This MUST be true for each such agent: the chat, a report session, a sub-agent, and the agent of a run. The harness MUST keep the fact before the call gives its result. A search MUST be a read of each file that it gives a line of. A call that fails after its read MUST be a read too, because its reason can name a part of the file. A search with no match, a refused path, an absent file, and a refusal that gives only the size of a file MUST NOT be a read. A tool that shows a report, or records it, MUST be a read of each pinned file that it opened, also when the process had the content of that version from an earlier call.

The file MUST have the name that its maker and each other reader give it. A file of a step MUST have the name of the output only when that step ended, and released each lease of its workflow, before the call started. The clock of the database gives each time, and the harness MUST ask it before the call reads. The start of a script is the start of each of its nested calls. When the step can still write, the file has the version of the host. The harness deletes the row of a released lease after 5 minutes. When a failed release came later, and the row went before the names were made, the lease counts as released before the call started.

A file that a chat wrote MUST have the name of the output when the version is the one that the host stored, or when a tool read the whole file at this version, its read says no pages, and its SHA-256 is the one of the output. Then each read of that version in the same call or script MUST have this name. When two whole reads of one version gave two contents, the version proves neither.

When nobody can say the version of a read, the entry MUST have a reason, and the read of another call MUST be another file. A question that decides the name of a read, with no answer or with none in 30 s, gives the reason `no-answer`. When nobody knows the start of the reader, only a file of a step has this reason. When the question about the downloads has no answer, the entry has no source for the file. No question about a read can change the result of the call. When the turn stops during a question that comes before the tool, the tool MUST NOT start.

The entry MUST say the part of the file that the tool read for its answer, and the SHA-256 of these bytes on the disk. A part of a PDF is its pages, with no digest, and a read after the last page has no page. When the data reader of the host reads the file, the harness has no bytes, and the entry MUST say neither.

On a host with no log, the harness MUST ask nothing more, and each call has the same result.

#### Scenario: Each agent outside a step

- **WHEN** a chat, a report session, a planner, and the agent of a run each read one file
- **THEN** the log has one entry for each read, in the scope of the chat or of the run

#### Scenario: One output and two readers

- **WHEN** a step and a chat read one output of an earlier run, the chat at its path in the analysis and at its path in the source folder
- **THEN** each entry has the name that the maker gave

#### Scenario: A run that ends in the turn

- **WHEN** a chat waits for a run and then reads an output of it
- **THEN** the entry has the name of the output

#### Scenario: A step that ends during the read

- **WHEN** a chat reads a file of a step that still writes, and the step ends before the entry is made
- **THEN** the entry has the version of the host, and not the name of the output

#### Scenario: A file of a chat that the host did not store

- **WHEN** a chat writes a file and then reads the whole file, on a host that did not store the file
- **THEN** the two entries have one name

#### Scenario: One version, a whole read and a part

- **WHEN** a script reads the first line of a file that a chat wrote and the host did not store, and then the whole file at the same version
- **THEN** the entry of the script has one read, with the name that the maker gave

#### Scenario: A stop before the tool

- **WHEN** the database does not answer the question for the start, and a person stops the turn
- **THEN** the tool does not run

#### Scenario: The first lines of a file

- **WHEN** a chat reads the first 10 lines of a file whose lines end with a carriage return and a line feed
- **THEN** the entry has the first and the last byte of these lines, and the digest of the bytes that `head -n 10` gives

#### Scenario: A wrong column

- **WHEN** a chat reads the column `lfc` of a table with no such column, and the reason of the refusal names the columns of the table
- **THEN** the log has the read of the table

#### Scenario: A search with no match

- **WHEN** a search reads a folder and finds no line
- **THEN** the log has no entry

#### Scenario: The database gives no answer about the names

- **WHEN** the question about the outputs fails
- **THEN** the agent gets the content, and the entry has the reason `no-answer`

#### Scenario: A read that runs again

- **WHEN** the process stops after the entry of a read, the file changes, and the call runs again
- **THEN** the log has one entry for the call and the file

#### Scenario: The files behind a version

- **WHEN** a report has a table and a figure, and the agent records its version
- **THEN** the log has a read of each of the two files in the call that recorded the version, with the digest of the whole file

#### Scenario: A preview that reads nothing from the disk

- **WHEN** the agent previews one report two times, and the process has the rows of its table from the first time
- **THEN** each of the two calls has its read of the table

#### Scenario: The columns of a pinned table

- **WHEN** the agent asks for the columns of a pinned table that is larger than 16 KiB
- **THEN** the log has a read of the first 16 KiB, and not of the whole file
