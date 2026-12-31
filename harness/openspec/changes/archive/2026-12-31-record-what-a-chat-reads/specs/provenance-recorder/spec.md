## ADDED Requirements

### Requirement: The log has what an agent outside a step read

On a host with a log, each file whose content a tool gave to an agent outside a step MUST be in the log, with the turn, the call, the person, and the model. This MUST be true for each such agent: the chat, a report session, a sub-agent, and the agent of a run. The harness MUST keep the fact before the call gives its result. A search MUST be a read of each file that it gives a line of. A call that fails after its read MUST be a read too, because its reason can name a part of the file. A search with no match, a refused path, an absent file, and a refusal that gives only the size of a file MUST NOT be a read. A tool that shows the pinned files or the blocks of a report session is not in this rule, because the facts of the report name these files.

The file MUST have the name that its maker and each other reader give it. A file of a step MUST have the name of the output only when that step ended, and released each lease of its workflow, before the call started. The clock of the database gives each time, and the harness MUST ask it before the call reads. The start of a script is the start of each of its nested calls. When the step can still write, the file has the version of the host. The harness deletes the row of a released lease after 5 minutes. When a failed release came later, and the row went before the names were made, the lease counts as released before the call started.

A file that a chat wrote MUST have the name of the output when the version is the one that the host stored, or when a tool read the whole file at this version and its SHA-256 is the one of the output. Then each read of that version in the same call or script MUST have this name. When two whole reads of one version gave two contents, the version proves neither.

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

### Requirement: The log has each script of a chat

On a host with a log, each script of a chat and of a report session MUST be one entry with the saved script, each file that it read, each file that it derived, the tools that it called, and its result. The link to the saved script MUST have the role `script`. A script that read and derived nothing MUST have its entry too, because no other entry names the maker of the saved script.

The entry MUST hold a derived file that the script did not wait for. It MUST be kept after each write of the script ended, and before the end of the script goes on: a result, a stop of the turn, or a failure of the host. A file that a nested `write_file` wrote has its own entry, and the entry of the script MUST NOT name it. A read of the script MUST NOT have an entry of its own.

A script of an agent with no scratch directory is not saved. Each nested read of it MUST be an entry of its own call, kept at the end of the script. A read that ended after the script gave it no content, thus it MUST NOT be an entry.

#### Scenario: A derived table

- **WHEN** a script of a chat reads `runs/{R}/{S}/output/de.csv` and derives `top.csv`
- **THEN** the log has one entry with the script, the read of `de.csv` with the name that its maker gave, and the file `top.csv`

#### Scenario: A script with no file

- **WHEN** a script of a chat calls a lookup only
- **THEN** the log has its entry with the saved script and the tool

#### Scenario: A script that a person stops

- **WHEN** a script derived a file, and a person stops the turn before the script ends
- **THEN** the log has the entry of the script with the file, and its result is not ok

#### Scenario: A derived file with no wait

- **WHEN** a script derives a file and does not wait for it
- **THEN** the entry of the script names the file

#### Scenario: A script of a planner

- **WHEN** a script of a planner reads two tables
- **THEN** the log has two reads, each one with the id of its nested call

## MODIFIED Requirements

### Requirement: The log has what a step read

For a step whose registration succeeded, the harness MUST keep one fact for each file outside the folder of the step that a command or a read tool of the step read. A file MUST have one name for each version that the step read, by each of its paths and by each of its readers. A read tool proves which version its own read got, and not which version a command got. Thus a file has a second read, with a reason, when the host cannot say which version a command got. A command MUST name the same files as its inputs.

A call of a read tool that fails after its read MUST be a read too, also from a script of the step, because its reason can name a part of the file.

A file of the own step is no file of another place, also at its path in an index root, and no such read is a fact of the step. A command that read the file at its path in the index root MUST have it as an input with the reason `no-version`.

A file of another step MUST have the name of an output only when an output of the ledger names it, and when that step ended, and released each lease of its workflow, before the reader started. The clock of the database gives each time. The harness deletes the row of a released lease after 5 minutes. When a failed release came later, and the row went before the names were made, the lease counts as released before the reader started.

A file of a chat MUST have the name of its item only at the version of the item, or at a version that a read tool of the step read whole with the SHA-256 of the item. Then each read of that version in the step MUST have this name. When two whole reads of one version gave two contents, the version proves neither.

When nobody can prove the version of a read, the fact MUST say so with one of these reasons:

- `not-in-view`: a command or the record of the host names the path, and the view of the start of the step does not hold it, or it is a record of the harness. A read tool got the version with its own view, thus it needs no proof of the start of the step.
- `no-answer`: a question about the read has no answer, a refusal, or no answer in 30 s. An absent path has this reason when a table that can show a file there gave no answer.
- `absent`: the host has no file there, and something shows that there was one, at this path or at another path of the file that somebody opened: a row of the harness, a read tool, the record of the host, or the version that the host gives for the other path. A data file and its index are one row of the listing, which shows the two. The row of a folder dataset shows none of its members.
- `version-changed`: the host knows only the version of now, or its record has two versions of the path.
- `no-version`: the host knows no version, or gives an empty one or one that is no well-formed Unicode.

The harness MUST examine the form of the versions that the host gives one time, where they enter. A list with another count, or with a version of another form, is no answer. It costs no other fact of the step.

A path outside each analysis and each index root, and an absent path that nothing shows as a file, MUST have no fact. No question about a read can stop the step.

A folder with more than 1,024 characters is never the output folder of an analysis. When the files of a step are in more than 1,000 folders that can be the output folder of an unknown analysis, the harness MUST ask the host for none of these folders, and each read in one of them MUST have the reason `no-answer`.

#### Scenario: A step reads files of other places

- **WHEN** a command reads a file of the project, a file of another analysis, a file of the own analysis, and a library of the system
- **THEN** the log has a read of each of the first three with its version, the command has them as inputs, and nothing names the library

#### Scenario: Two paths of one output

- **WHEN** a command reads the output of an earlier step at its path in the analysis and at its path in the index root, and a read tool reads it too
- **THEN** the log has one read, with the name that the maker gave

#### Scenario: A file of a chat that a tool and a command read

- **WHEN** a chat wrote a file that the host did not store, a read tool of a step reads the whole file, and a command of the step gets the same version
- **THEN** the log has one read, with the name that the maker gave, and the command has it as an input

#### Scenario: A wrong column in a script of a step

- **WHEN** a script of a step reads the column `lfc` of a table with no such column, and the reason of the refusal names the columns of the table
- **THEN** the log has a read of the table with its version

#### Scenario: A step that did not end

- **WHEN** a step reads a file of a step that can still write
- **THEN** the read has the version of the host, and not the name of the output

#### Scenario: A file of a step with no output

- **WHEN** two steps read a file in the folder of a step that completed, no output names the file, and its bytes changed between the two reads
- **THEN** each read has the version of the host, and the two reads have two names

#### Scenario: A canceled step that can still write

- **WHEN** a step starts after the cancel of an earlier step, reads a file of that step while its machine still writes, and the machine goes before the end of the reader
- **THEN** the read has the version of the host, and a second reader that got other bytes has another name

#### Scenario: The own step at its path in the index root

- **WHEN** a command reads a file of its own step at the path of the file in the index root, and the record of the host has the file too
- **THEN** the step has no read of it, and the command has it as an input with the reason `no-version`

#### Scenario: Two processes with two clocks

- **WHEN** the process that ends a step has a clock that is one hour ahead, and a later step reads its output
- **THEN** the read has the name of the output

#### Scenario: An analysis outside the list

- **WHEN** a step reads an output of an analysis of the project that the view does not name, at its path in the index root
- **THEN** the harness asks the host for the analysis of the folder, and the read has the name of the output
- **AND** the read has the reason `no-answer` when the host does not answer

#### Scenario: A list of too many folders

- **WHEN** the capture reports files in 1,001 folders that can be the output folder of an unknown analysis, and a file of the project
- **THEN** the host gets no question about a folder, each file in these folders has the reason `no-answer`, and the file of the project has its version

#### Scenario: A read with no known version

- **WHEN** the host cannot say which version of a file a step read
- **THEN** the log has a read with the reason

#### Scenario: A path with no file

- **WHEN** a program probes a path where the host has no file, and no row and no other reader shows one
- **THEN** the log has no read of it

#### Scenario: A lost file with two paths

- **WHEN** a read tool or a second command reads a file of an analysis at its path in the index root, and the host has no file at the path in the analysis that a command opened
- **THEN** the command has a read of the file with the reason `absent`

#### Scenario: A lost data file with an index

- **WHEN** a command opened `a.bam` and `a.bam.bai`, the listing has one row for the two, and the host has none of them now
- **THEN** the log has a read of each one with the reason `absent`

#### Scenario: A version of another form

- **WHEN** the host gives `{ kind: "unknown", now: null }` for one of two paths
- **THEN** each read of the question has the reason `no-answer`, and the step keeps its other facts

#### Scenario: A read tool counts the rows of a table

- **WHEN** the agent of a step reads the regions of a table, and a region has rows
- **THEN** the log has a read of the table with its version

#### Scenario: A downloaded file

- **WHEN** a step downloads a file and then reads it, and the host knows only its version of now
- **THEN** the read has this version and the source of the download

#### Scenario: A host that does not answer

- **WHEN** the question about the versions of the files throws, is refused, or gets no answer
- **THEN** the step completes, and each read of the question has the reason `no-answer`

#### Scenario: A record that the host does not give

- **WHEN** only the question about the record of the host has no answer
- **THEN** each read has the version that the host gives for its path, and the word of the reads is `no-answer`

### Requirement: The log has each file that a chat wrote

On a host with a log, each write of a file tool in a chat MUST be an entry with the turn, the call, the person, and the model. A file that a script derived MUST be in the entry of its script. The harness MUST keep the fact after the file is in its place and before the call gives its result. A stop of the turn, a move of the call to the background, or the end of its script MUST NOT lose the fact. A nested call of a script MUST have the turn of its script and its own start, and a call of a sub-agent MUST have the turn of the sub-agent.

A write that did not change the place of a file MUST NOT be an entry. On a host with no log, the harness MUST keep no fact.

#### Scenario: A write in each place of a chat

- **WHEN** a chat writes a file in a turn, in the background, and from a script that does not wait for the write
- **THEN** the log has one entry for each write, with the turn of the chat

#### Scenario: A script that ends before its write

- **WHEN** a script starts a write and does not wait for it, and the store is slow
- **THEN** the result of the script comes after the fact of the write is kept

#### Scenario: A stop after a write

- **WHEN** a script wrote a file, and a person stops the turn before the script ends
- **THEN** the log has the entry of the write

#### Scenario: One call id in two turns of a chat

- **WHEN** two turns of one chat each write one file, and the two calls have the same id
- **THEN** the log has two entries

#### Scenario: A crash after a write

- **WHEN** the process stops after the file is in its place and before the fact is kept, and the call runs again and can write the file
- **THEN** the log has the entry one time, for a new file and for an edit

#### Scenario: Another writer after a crash of an edit

- **WHEN** the process stops after an edit, and another writer changes the file before the edit runs again
- **THEN** the edit fails, and the log has a gap for its call, because nobody knows if it wrote the file

#### Scenario: A removed file after a crash of an edit

- **WHEN** the process stops after an edit, and another writer removes the file before the edit runs again
- **THEN** the log has a gap for the call of the edit

#### Scenario: A script that runs again

- **WHEN** the process stops while a script runs, and the script runs again
- **THEN** the log has a gap for the call of the script, and an entry for each write of the second run

### Requirement: The log has each download

On a host with a log, each request of a download that placed a file MUST be in the log with each placed file, its version, and its source. A request with many files MUST be more than one entry, because the process does no other work while it makes an entry. The entries MUST be kept in the transaction of the record of the source, thus no record of a source exists without its entry. A file with no permanent key has no record of its source, and it MUST be in an entry. A download of a step belongs to its run, and a download of a chat belongs to the chat.

When a file came into the folder of the project and the harness has no fact of it, the log MUST have a gap for the call. A file that is in its place before the download moves it counts too, because an earlier run of the call can have moved it. A conflict at one file MUST NOT end the look at the places of the others. A place that the harness cannot examine MUST be a gap, because the file there can be the one of an earlier run. When the host gave a place for some of the files and said nothing of the others, the gap MUST be kept before the entry of the placed files. A download whose transfer fails, that can make no folder for its first file, or whose files the host refused, MUST NOT be a gap.

#### Scenario: A download of a chat

- **WHEN** a chat downloads two files from two addresses in one call
- **THEN** the log has two entries with the person, the model, and the source of each file

#### Scenario: A large archive

- **WHEN** a download extracts an archive with more than 1,000 files
- **THEN** no entry has more than 1,000 files, and each file is in one entry of the call

#### Scenario: A file with no key

- **WHEN** the host gives a key for one of two placed files, or for none of them
- **THEN** the entry has the two files

#### Scenario: The record of the source fails

- **WHEN** the project took the files, and the transaction of their sources rolls back
- **THEN** the log has no entry for the files, and it has a gap for the call, in the scope of the chat or of the run

#### Scenario: A download in a step

- **WHEN** an agent of a step downloads a file
- **THEN** the entry is in the scope of the run, and it names the step

#### Scenario: A folder that nobody can make

- **WHEN** a download cannot make the folder of its first file
- **THEN** the log has no gap

#### Scenario: An unreadable file after an earlier run

- **WHEN** the process stopped after files of a download came into the project, and the second run cannot read the file at the path of the first or of the second one
- **THEN** the log has a gap for the call

#### Scenario: A conflict after an earlier run

- **WHEN** the process stopped after files of a download came into the project, and the second run finds another file at the path of the first or of the second one
- **THEN** the log has a gap for the call

### Requirement: A call that lost its process is a gap

A background call that has no process and that can write files MUST be a gap, kept in the transaction that ends the call. A call of another tool and a call of a sub-agent MUST NOT be a gap. After the harness stopped its recorder, the harness MUST NOT keep an end or a long output of a background call that writes files. The call can have a file with no fact, and nobody can read an output with no end.

#### Scenario: A write whose process stopped

- **WHEN** a background write loses its process, and the next start ends the call
- **THEN** the log has one gap with the turn and the call

#### Scenario: A lookup whose process stopped

- **WHEN** a background lookup loses its process
- **THEN** the log has no gap

#### Scenario: A stop of a call with no process

- **WHEN** a person stops a background write whose process is gone
- **THEN** the log has one gap for the call

#### Scenario: The recorder stops before the fact

- **WHEN** the harness stops while a background write waits for the database
- **THEN** the call has no end and no kept output, and the next start gives its gap
