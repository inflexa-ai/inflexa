# provenance-recorder Specification

## Purpose
Defines how one fact of the harness becomes one entry of the provenance log of an analysis: its permanent name, its group, its content, and the names of its files. It also defines how a fact is kept, gets its number, and reaches the log of the host.

## Requirements

### Requirement: A fact has one permanent name

The harness MUST give each fact an `eventId` that depends only on the values that identify the fact. The same fact gives the same `eventId` in each process and at each time. Two different facts of one analysis MUST NOT have one `eventId`, whatever text their ids and paths hold.

#### Scenario: A fact comes again

- **WHEN** a restart reports the same fact with another time, model, or duration
- **THEN** the `eventId` and the `scope` are the ones of the first report

#### Scenario: One call id in two turns

- **WHEN** two turns of one chat each have a tool call with the id `c1`
- **THEN** the two calls have two `eventId`s, and the document has two activities

#### Scenario: One call wrote other bytes in its second run

- **WHEN** a script writes a file, and its second run writes other bytes to the same path
- **THEN** the two runs are two facts, and an equal second run is the first fact again

#### Scenario: Two calls of a step wrote the same bytes

- **WHEN** two calls of one step write the same bytes to one path
- **THEN** the two writes are one fact, because the step made one version of the file

#### Scenario: A step read two parts of one file

- **WHEN** a step received two ranges of one version of a file
- **THEN** it is one fact, whose read holds the two ranges

#### Scenario: A text with a separator, or a long text

- **WHEN** a path, a step id, or a call id holds a quote, a `|`, a `/`, or 300 characters
- **THEN** each fact has its own `eventId`, and the log accepts it

### Requirement: A fact has one group

The `scope` MUST be the run for each fact of a run, the chat for each fact of a chat or a report session, and `analysis` for the creation of the analysis. A call of a run agent during its run belongs to the run. After the run, it belongs to the chat that asked.

#### Scenario: A run agent reads a file

- **WHEN** a run agent reads a file during its run, and reads it again for a chat after the run
- **THEN** the first read is in the scope of the run, and the second one in the scope of the chat

### Requirement: The content of an entry depends on the fact only

The delta MUST have each time from the fact, and no time of the recorder. A fact with no time gives no time.

#### Scenario: Two clocks

- **WHEN** two processes make the entry of one fact at two times
- **THEN** the two deltas have the same bytes

### Requirement: A fact that cannot become an entry is a gap

The harness MUST give a `gap` with the `eventId`, the `scope`, and a reason when a fact can have no entry. A failure of the host or of the kernel MUST NOT throw.

#### Scenario: The run id is not a UUID

- **WHEN** a fact names the run `a-b` and the step `c`, and another one the run `a` and the step `b-c`
- **THEN** each one is a gap with the reason `bad-id`, and the two have two `eventId`s

#### Scenario: The kernel refuses the event

- **WHEN** a path is not well-formed Unicode, or the host fails to name the person
- **THEN** the result is a gap with the reason `refused` and the cause

#### Scenario: A call or a turn was cut

- **WHEN** a stop cut a call with files before its record, or the process of a turn was gone at its stop
- **THEN** the result is a gap with the reason `interrupted`

### Requirement: A file has one name

An output of a run MUST have the same name for its maker and for each reader, with each spelling of its path, and also when the reader does not know its hash. A file of a chat MUST have the name of its maker for each reader that has the item of the file. Two contents of one path MUST NOT have one name when the hash of the maker, the size of an output or of a file of a chat, or the version of each other file tells them apart. An output of a step that ended, with the size of its item, MUST have the name that its maker gave it, and the read MUST hold the version that the reader received. A file of a step that did not end MUST NOT have the name of the output for a reader outside the step.

#### Scenario: An output before and after it moves

- **WHEN** a step of the analysis A writes `runs/R/S/output/x.csv`, a step of B reads it as `/A/runs/R/S/output/x.csv`, and another one reads it in the output folder of A in the project
- **THEN** the three have one name

#### Scenario: A command ran a script before an edit

- **WHEN** a step writes a script, runs it, edits it, and runs it again
- **THEN** the two commands use two files, and each one is the file of the write that made its bytes

#### Scenario: A step wrote the last bytes of a path two times

- **WHEN** a step writes the bytes A, then B, then A again to one path
- **THEN** the two writes of A are one file, which is the output, and the write of B is another file

#### Scenario: A step removed a file that it wrote

- **WHEN** a step writes the bytes A, then B, then C to one path, and then removes the file
- **THEN** the three writes are three files, and none of them has the name of the output

#### Scenario: A chat reads a file of a step that still runs

- **WHEN** a chat reads a script of a running step, and the step then edits the script and ends
- **THEN** the read has the version that the host gave, and it does not have the name of the last bytes of the script

#### Scenario: A file of a person in the folder of a run

- **WHEN** a person saves a file in the folder of an ended step of the run R, and no item of the harness has its path
- **THEN** a reader gives it the name of an output of the run R, because the path is the only evidence

#### Scenario: A member of a dataset

- **WHEN** a step reads one file of a folder dataset that another step made
- **THEN** the file has the name that its maker gave it

#### Scenario: Somebody changed the output

- **WHEN** the file at the path of an output has another size than the item of the maker
- **THEN** it has another name, which holds the version of the read

#### Scenario: Somebody replaced the output with a file of the same size

- **WHEN** two steps read an output of one size, and the host gives them two versions
- **THEN** the file has the name of its maker, and the two reads hold the two versions

#### Scenario: Output folders inside one another

- **WHEN** a path is in the output folders of two analyses, and one folder is inside the other
- **THEN** the file belongs to the analysis of the inner folder

#### Scenario: A file of a person beside the outputs

- **WHEN** the output folder is the root of a source folder, and a person has the file `reports/x.docx` there
- **THEN** it is a file of the project, and no analysis is its maker
- **AND** the same is true for the files `report-sessions/budget.csv` and `report-sessions/my files/x.csv`, which are in the folder of no session

### Requirement: A read that nobody can identify is an entry

The path of an output of a run names the file. When neither the path nor a version names the bytes of a read, the harness MUST still give the read an entry, with a reason. Two such reads of one path in two steps or two calls MUST be two files.

#### Scenario: A script changed while its own step read it

- **WHEN** nobody can say which write of a step made the bytes that a command of the step read
- **THEN** the read has the reason, and it does not have the name of a write

#### Scenario: Two steps read a path with no version

- **WHEN** two steps read one project file, and the host gives no version
- **THEN** each step has an entry with the reason `no-version`, and the document has two files

### Requirement: An entry names who acted

The host MUST name each actor. A run names who started it, and a step names the program. An act of a chat names the person. The harness gives the host only the opaque id of the person. Each model is the one that answered, with the vendor that the host knows, or `unknown`. An act whose model nobody recorded names none, and says so.

#### Scenario: A host that names the program as the starter

- **WHEN** a host says that the program starts each run
- **THEN** the run and the calls of its run agent name the program, and a file of a chat names the person

#### Scenario: A step with two models, and with none

- **WHEN** a step used a fallback model, and another step ended before the first reply
- **THEN** the first one names the two models, and the second one names none

### Requirement: A fact is kept before its work counts as done

A caller MUST be able to wait until its facts are kept, and to keep its facts in the transaction of its act. A kept fact MUST NOT get lost when the process stops. The same fact kept again MUST change nothing, also when its content is different: the first one stays. A list of facts MUST keep its order.

#### Scenario: The process stops before the log has the fact

- **GIVEN** a kept fact, and a log that gives no answer
- **WHEN** the process stops, and a new one starts with a log that answers
- **THEN** the log has the entry of the fact one time

#### Scenario: The act rolls back

- **WHEN** an act keeps a fact in its transaction, and the transaction rolls back
- **THEN** the log never gets the fact
- **AND** the next fact of the scope has the number that the lost one would have had

#### Scenario: A restart reports the same facts

- **WHEN** a restart reports a fact again with another time
- **THEN** the log has one entry, with the time of the first report

### Requirement: A defect of a fact costs only that fact

A fact that the store or the log cannot take MUST NOT fail the act or stop the caller, and it MUST NOT cost another fact. It becomes a `gap` with the name, the scope, and the number of the fact. If the store cannot take the gap, the harness MUST write one record of the level error with the `eventId`.

An error of the database that a later try can pass is no defect of a fact. In the transaction of an act, such an error MUST fail the act, thus no act commits without its fact.

#### Scenario: One fact of a list has no correct content

- **WHEN** a list of three facts has one that the kernel refuses
- **THEN** the log has two entries and one `gap` with the reason `refused`, with the numbers 0 to 2

#### Scenario: The store refuses each row

- **WHEN** an act keeps two facts in its transaction, and the store refuses each row
- **THEN** the act commits, and the diagnostics have one error for each of the two facts

#### Scenario: A lock does not come in time

- **WHEN** an act keeps a fact in its transaction, and the lock of the row does not come in time
- **THEN** the act cannot commit, and the fact is neither kept nor a gap

#### Scenario: An analysis with an id that no log takes

- **WHEN** a fact names an analysis whose id is not a lowercase UUID
- **THEN** no row is stored, the diagnostics have one error, and the act goes on

### Requirement: A caller waits only for a database that does not answer

Outside a transaction, a caller MUST wait while the database is away, while it refuses the login of the harness, and while it answers with an error that a later try can pass. It MUST NOT wait for any other error. An error with which the server refuses a login or ends a session says nothing about a fact, thus it MUST be a reason to wait, with each code and in each language of the server. A stop of the harness MUST end the wait, and the caller MUST get an error when not all of its facts are kept.

#### Scenario: The database is away for a moment

- **WHEN** the database refuses three connections, and then answers
- **THEN** the caller continues after the fact is kept

#### Scenario: The server refuses the login for a moment

- **WHEN** a server whose messages are not in English refuses the connections of the role of the harness, and then accepts them
- **THEN** the caller continues after the fact is kept, and the fact is no gap

#### Scenario: The server ends the session of an insert

- **WHEN** a server whose messages are not in English ends the session while it stores a fact
- **THEN** the caller continues after the fact is kept, and the fact is no gap

#### Scenario: The server refuses a row

- **WHEN** the server refuses the content of a fact, and the session still answers
- **THEN** the caller continues with no wait, and the fact is a gap

#### Scenario: The harness stops during the wait

- **WHEN** the harness stops while a caller waits for the database, and the last try fails too
- **THEN** the caller gets an error

#### Scenario: The last try after a stop keeps the fact

- **WHEN** the harness stops while a caller waits for the database, and the last try keeps the fact
- **THEN** the caller gets no error, and the fact is kept

#### Scenario: The server ends the session of an act during its insert

- **WHEN** the server ends the session of an act while it stores a fact in the transaction
- **THEN** the act fails, and the fact is neither kept nor a gap

#### Scenario: A transaction loses its connection

- **WHEN** the connection of the transaction of an act is gone
- **THEN** the act fails, as it does with no recorder

### Requirement: The numbers of a scope have no hole

The `order` of the facts of a scope MUST start at 0 and go up by one, with no number two times. A fact that was kept before another act started MUST have the lower number of the two. The numbers MUST stay correct with two processes, after a restart, and after a purge of the analysis.

#### Scenario: Two processes number one scope

- **WHEN** two processes send the 1,000 kept facts of one scope at the same time
- **THEN** the log has 1,000 entries, with the numbers 0 to 999

#### Scenario: A purge between two facts

- **GIVEN** three facts that the log has, and one that waits
- **WHEN** the analysis is purged, and then the recorder sends
- **THEN** the fact that waited has the number 3
- **AND** a report of an earlier fact adds nothing to the log

### Requirement: Each kept fact reaches the log

The recorder MUST send each kept fact to the log of the host, signed, in the order in which the facts were kept. It MUST send again after an answer that got lost, and the entry MUST then be the same one. When the host does not answer, or answers that a later try can pass, the facts MUST wait, and no run, chat, or report sees it. An analysis whose facts wait MUST NOT stop the facts of another one. The other one can wait for the time limit of a request, when more analyses than the recorder sends at one time have a log that hangs. The harness MUST make no request to a host in a transaction. After the recorder saw that a signature of a page of facts failed, also because the signer of the host threw, it MUST start no other signature for that page.

#### Scenario: The answer of the log gets lost

- **WHEN** the log takes the entries, and the recorder gets no answer
- **THEN** the recorder sends them again, and the log has each one time

#### Scenario: The log of one analysis is away

- **WHEN** the log gives no answer for the analysis A, and it answers for B
- **THEN** the log has the facts of B, and the ones of A wait

#### Scenario: A large fact

- **WHEN** the content of a fact is larger than one entry
- **THEN** each part is an entry with the number of the fact, and the document has the full content

#### Scenario: The signer of the host throws

- **WHEN** an analysis has 64 waiting facts, and the signer throws at each request
- **THEN** the signer gets only the requests that started before the recorder saw its first failure, and the facts wait

### Requirement: An entry that the log refuses becomes a gap

When the log refuses one entry for a defect of that entry, the recorder MUST send a `gap` in its place, with a reason, and it MUST keep the content of the fact in the store while the analysis is not purged. Each other entry MUST reach the log. A `gap` that the log has already MUST end the work on the fact.

#### Scenario: The log has another content for a fact

- **WHEN** the log refuses the second one of three entries, because it has another content for its `eventId`
- **THEN** the log has the first and the third entry, and a `gap` with the reason `replay-differs` and the number of the second one

#### Scenario: The log refuses the last part of a large fact

- **WHEN** the log has the first parts of a fact, and it refuses the last one
- **THEN** the log has a `gap` for the fact, and the next fact reaches the log

### Requirement: A host turns the recorder on

The recorder MUST run only when the host gives the log, the signer, and the actors. It MUST start after the start of the durable engine and send what an earlier process left. At a stop, it MUST stop after the work that reports facts and before the database connections close. It MUST send the rest for 5 seconds at most, and what is left waits for the next start. After that limit it MUST NOT send an entry to the log and MUST NOT start another signature.

#### Scenario: A host with no log

- **WHEN** a host boots the harness with no log
- **THEN** no fact is stored and no request is made

#### Scenario: A log that never answers, at a stop

- **WHEN** the harness stops while a request to the log gets no answer
- **THEN** the stop ends after 5 seconds, and the facts wait in the store
