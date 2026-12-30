# provenance-recorder Specification

## Purpose
Defines how one fact of the harness becomes one entry of the provenance log of an analysis: its permanent name, its group, its content, and the names of its files. It defines what the log has of a step, and that no secret of a listed form is in a text of the log. It also defines how a fact is kept, gets its number, and reaches the log of the host. At last, it defines the snapshot of the log of a quiet analysis.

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

### Requirement: The log has the approval and the start of a run

The launch of an approved plan MUST keep the approval in the transaction that starts the run. No other code keeps it. A run MUST keep its start before its first step starts, and it MUST wait until the store has it. The start names the ids of the source folders that the run can see. When the host cannot give them, or gives no answer in 30 seconds, the start MUST say that they are unknown, and the run MUST go on.

#### Scenario: A person approves a plan

- **WHEN** a person approves a plan, and the run starts
- **THEN** the log has one approval with the person and the time of the approval, and one start of the run with the ids of its source folders

#### Scenario: A launch with no approval

- **WHEN** an agent starts a run with no approval of a person
- **THEN** the log has the start of the run and no approval

#### Scenario: A launch that starts nothing

- **WHEN** the transaction of a launch rolls back
- **THEN** the store has no approval

#### Scenario: The host does not give the folders

- **WHEN** the host refuses the question for the folders, or it gives no answer in 30 seconds
- **THEN** the start says that the folders are unknown, and the first step starts

#### Scenario: The database is away at the start

- **WHEN** the database does not keep the start of the run
- **THEN** no step starts before the database keeps it

#### Scenario: A summary that no log takes

- **WHEN** the summary of the plan is not well-formed Unicode
- **THEN** the log has a gap for the start of the run, and the run goes on to its end

### Requirement: The writer that ends a run keeps its end

The body of a run, the run canceler, and the launch of a retry can each end the row of a run, and one of them wins. The launch of a retry ends the paused run that it continues. The writer whose write ended the row MUST end the open steps and keep the facts of the end in the transaction of that write. No other code keeps the end of a run, thus the log has an end only when the row has it. A writer whose write is refused MUST keep nothing. If the facts cannot be kept, the row MUST NOT end, and a launch MUST start nothing.

The facts of an end are the start of the run, the end of each started step, the reason that the log does not hold each read of the step, and the end of the run. They MUST come from the rows of the run and of its steps. The end names its writer. When the body kept the start before, the first one stays. When no parse accepts the row of a step, the row of the run MUST end, the log MUST get the start and the end of the run with no end of a step, and the diagnostics MUST have one record of the level error.

A step has an end only when the run started it. The synthesis, a step that the run took from an earlier run, a skipped step, and a step that never started MUST have none. A blocked step is `failed`.

When a step has no last write of its own, the writer that ends the run gives its end. In a run that ends by itself, or whose body failed, a step that the body saw as failed is `failed`. A step that the end of the run cut is `canceled`.

#### Scenario: A run ends by itself

- **GIVEN** a run with a completed step, a blocked step, a step that never started, and a reused step
- **WHEN** the run ends
- **THEN** the log has the end of the first two steps, `completed` and `failed`, and one end of the run from its body
- **AND** it has no end of the synthesis and of the other two steps

#### Scenario: The body of a run fails

- **GIVEN** a run with a step that died before its last write, and a step that still runs
- **WHEN** the body of the run throws
- **THEN** the log has the end `failed` of the first step, the end `canceled` of the second one, and one end of the run from its body

#### Scenario: A person cancels a run

- **WHEN** a person cancels a run while a step runs
- **THEN** the log has the end `canceled` of the step, and one end `canceled` of the run from outside

#### Scenario: A cancel and the end of the body at one time

- **WHEN** the body and a cancel end the run at the same time
- **THEN** the log has one end of the run, and its status is the one of the row

#### Scenario: The facts are not kept

- **WHEN** the store cannot keep the facts of the end, and a later try can pass
- **THEN** the row of the run stays `running`

#### Scenario: A cancel before the start

- **WHEN** a person cancels a run before its body starts
- **THEN** the log has the start of the run, with unknown folders, and its end

#### Scenario: A run that names no person

- **GIVEN** a run whose row has no person
- **WHEN** a person cancels it
- **THEN** the log has a gap for the start of the run with the reason `no-person`, and the end of the run

#### Scenario: An approval that names no person

- **WHEN** the approval of a run has an empty user id
- **THEN** the log has a gap for the approval with the reason `no-person`

#### Scenario: A step row cannot be read

- **GIVEN** a run with a step row that no parse accepts
- **WHEN** the run ends
- **THEN** the row of the run ends, the log has the start and the end of the run and no end of a step, and the diagnostics have one error

#### Scenario: The launch ends the paused run

- **WHEN** a person retries a paused run
- **THEN** after the commit of the launch, the log has the end of each started step of the paused run and one end `canceled` of the paused run from outside
- **AND** no open step of the paused run is left

#### Scenario: The facts of the paused run are refused

- **GIVEN** a paused run, and a store that refuses the facts one time
- **WHEN** a person retries the run
- **THEN** no new run starts, and the paused run stays paused with its steps as they were
- **AND** a second retry ends the paused run and starts the new one

### Requirement: The body waits for the database at its end

While the transaction that ends a run fails with an error that a later try is known to pass, the body MUST do it again, with no limit of the tries. Each other error MUST have 5 tries in total, because a database can also refuse a try for a moment with an error that no rule knows. A cancel of the run MUST end the wait, and so MUST a stop of the harness. After the fifth of the other errors, the body MUST keep no end of the run, because the row says `running`. The canceler that later ends the row MUST keep the end as one from outside, with the status that it writes.

#### Scenario: The database is away at the end

- **GIVEN** a run whose body is at its end, and a database that refuses the transaction for longer than some tries
- **WHEN** the database answers again
- **THEN** the row ends, and the log has the end of each started step and one end of the run from its body
- **AND** the outcome of each step is counted one time

#### Scenario: An unknown error at the end

- **GIVEN** a run whose body is at its end, and a database that refuses one login of its status write with a code that no rule knows
- **WHEN** the database takes the next login
- **THEN** the row ends, and the log has the end of each started step and one end of the run from its body

#### Scenario: A cancel while the body waits for the database

- **GIVEN** a body that waits for the database at its end
- **WHEN** a person cancels the run through a database that answers
- **THEN** the row is `canceled`, and the log has one end of the run, from outside
- **AND** the body does no act of the run end and keeps nothing after it

#### Scenario: A cancel after a failed write

- **GIVEN** a run whose status write the database refused for good, thus the log has its start and no end
- **WHEN** a person cancels the run
- **THEN** the row has the status that the body recorded, and the log has the end of each started step and one end of the run from outside, with that status

### Requirement: A stop of the harness loses no fact of a run

When the harness stops while the body of a run waits for the store, the workflow of the run MUST stay open, and the next process MUST continue it. The log then has each fact one time. A host with no log MUST NOT get a question for the folders from the start of a run, and no fact is stored.

#### Scenario: The harness stops while the store is away

- **GIVEN** a run whose body waits for the store
- **WHEN** the process stops, and a new process starts with a store that answers
- **THEN** the run goes on to its end, and the log of the host has one entry for the start and one for the end of the run

#### Scenario: A host with no log runs a plan

- **WHEN** a host with no log runs a plan to its end
- **THEN** no fact is stored, and the durable operations of the run are the same as with a log

### Requirement: The log has what a step made

For a step whose registration succeeded, the harness MUST keep one fact for each version that a file tool wrote, one fact for each command that a machine took, and one fact for each result. A result MUST have the name of the output, and its fact MUST name the call that made its bytes. When nobody knows that call, the fact MUST name the step only. A version that is no result MUST NOT have the name of the output. A step whose registration did not succeed keeps none of these facts.

#### Scenario: An edited script

- **WHEN** a step writes a script, runs it, edits it, and runs it again
- **THEN** the log has the two versions, each one with its write, and each command names the version that it ran
- **AND** the output of the two commands names the second one as its writer

#### Scenario: A template runs its script

- **WHEN** the capture reports the script of a template also as a write of the command that runs it
- **THEN** the script has the call of the template as its writer, with the facts of the template

#### Scenario: A result with no known writer

- **WHEN** no act of the step wrote a result, for example the summary of the host
- **THEN** its fact names the step, and no command

#### Scenario: A file that is no result

- **WHEN** a step removes a file that a tool wrote, or leaves a file that has no item in its outputs
- **THEN** no fact gives it the name of an output

#### Scenario: A file that the host did not store

- **WHEN** a registration succeeds, and the host says that it did not store a file that has an item in the outputs of the step
- **THEN** the fact of that file has the name of the output

#### Scenario: A command with no file

- **WHEN** a command reads and writes no file of the step, or its machine dies
- **THEN** the log has the command with its exit code, and `-1` when no process gave one

#### Scenario: A command with no list of its files

- **WHEN** nobody knows the files of a command
- **THEN** each result that the command changed has no known writer
- **AND** each result that it did not change keeps its writer

#### Scenario: A command past its deadline

- **WHEN** a command started, and its call ended with an error
- **THEN** the log has the command with the exit code `-1` and with no file

#### Scenario: A command that never started

- **WHEN** no machine takes a command, because its machine is dead or has no exec token
- **THEN** the log has no entry of that command

#### Scenario: A template that fails after its script landed

- **WHEN** the call of a template puts its script in place and then ends with an error
- **THEN** the log has the script with that call as its writer, and it has the command only when the command started

#### Scenario: A command that restores a file

- **WHEN** a tool writes A and then B at one path, and a command writes A there again
- **THEN** the result has one fact, and its writer is the call that wrote A first

#### Scenario: A capture that misses a change

- **WHEN** a file changes and the capture does not report the change, for example with a move of its folder or with a program in the background
- **THEN** no fact names a command as the writer of a result, unless a hook inside the command reported a write of that file
- **AND** no command has a read with bytes that it did not read, unless two folders changed places during the command and the capture did not report it

#### Scenario: A registration that the host refuses

- **WHEN** the registration of a step does not succeed
- **THEN** the log has only the end of the step

### Requirement: A text in the log has no secret of a listed form

A free text of an entry MUST have no secret of a listed form. The free texts are the words of a command, the settings and the reasons of a template, the plan summary of a run, and the title of a report. The count of the words of a command line MUST stay. An entry MUST NOT have the environment of a command.

The secret words are the ones of the shown tool calls (`tool-call-values`): a name matches when it ends with the word, whatever its case, its `_`, and its `-`. The forms are:

1. Each secret format of `redactSecrets`, also when a blank or a line break splits it, for example an `sk-ant-` key, an AWS key, a GitHub token, a JWT, a `Bearer` token, or a connection string.
2. A private-key block.
3. The password of a URL, in `scheme://user:password@host`. A user with a `/`, a `?`, a `#`, or a blank is not in this form, and neither is a password with a `/`, an `@`, a quote, or a blank.
4. The password of a `-u user:password`, `-uuser:password`, `--user user:password`, or `--user=user:password` option, also on the next line behind a backslash. The user can have quotes, and then it can have blanks. The quote can also stand before the option. The option and the user can be two strings of a list, also on two lines. A user in a line has at most 500 characters and no line break.
5. The value of an option with a secret name and one or two dashes, behind a blank, an `=`, or a line that goes on after a backslash. The option and the value can be two strings of a list, also on two lines. A value that starts with `--` is an option and no value. A value has a character that is no blank, no quote, no comma, no `\`, and no `]`.
6. The value of a secret name behind `=`, `==`, `+=`, `:=`, `=>`, `<-`, or `<<-`, with or without blanks around it: a variable, an argument of a function, a parameter of a URL, or an item of a map. The name can be in quotes and in brackets.
7. The value of a secret name behind `:`: a header, a cookie, a field of JSON, or a line of YAML. The name can be in quotes.
8. The value of a setting of a template with a secret name, whatever the value is.

From the start of the first secret on, the rest of the text MUST go, and the marker is at that place. The harness looks for no end of a secret. The start of a secret of the forms 4 to 7 is directly behind its `=`, its arrow, its `:`, or its option.

Each word of a command is a text of its own, thus the other words MUST stay. The next word of an option with a secret name is a value as a whole. The next word of `-u` or `--user` is a user and its password, whatever characters the user has.

More text than the secret goes. A secret in another form stays.

#### Scenario: A password in a command line

- **WHEN** a line of a shell has a password in a flag, in a URL, in a header, or in a variable, for example `PGPASSWORD=ab,cd psql -h db`
- **THEN** the entry has the line up to the place of the password, and then the marker
- **AND** it has no part of the password and no text behind it, thus not `psql -h db`

#### Scenario: A secret in one word

- **WHEN** a command has the words `env`, `PGPASSWORD=a b;c`, and `psql`
- **THEN** the entry has `env`, `PGPASSWORD=` with the marker, and `psql`

#### Scenario: Two secrets in one line

- **WHEN** a line has a secret of a listed form, and then a second one of the same form or of another one
- **THEN** the entry has no part of the two

#### Scenario: A line inside another line

- **WHEN** a command is `bash -c "cd /x && PGPASSWORD=\"a b\" psql -h db"`
- **THEN** the entry has `cd /x && PGPASSWORD=`, and no part of the password

#### Scenario: A setting with a secret name

- **WHEN** a template has the setting `db_password`
- **THEN** the entry has the name of the setting, and a marker in place of its value

#### Scenario: A text with no secret

- **WHEN** a text has only names such as `max_tokens`, a comparison, or an address with a port
- **THEN** the entry has the text with no change

### Requirement: A command names the version of the step that it read

For each file of its own step that a command read, its fact MUST name the version that was there at that time. The harness MUST look at the files that a write or a command named, after the write or the command and before the next one. A read MUST have a known version only when the look before the command and the look after it found the same version, the bytes of that version are known, and no command reported a folder above the file as written after that version was found. After such a report, a look before it MUST NOT show who wrote the file. In a folder that the capture does not watch, no look before a command MUST show that the command wrote the file. Each other read MUST have an unknown version with a reason. A read that the capture reported MUST stay, unless the path is a folder or the command made the file. A script that a command wrote and ran is a read with an unknown version, when its path is a word of the command line. When a hook reports that the command wrote the file and only the watch reports its open, the reason MUST be `open-of-write`. The fact MUST name a script of a command only when a hook reports that the command read it.

A look MUST NOT follow a link, and it MUST end in a limited time. A look that fails MUST NOT fail the write or the command before it. The log knows a change of a file only from its version: a change between a write and its look counts as a part of the write, and two changes that give one version count as one.

#### Scenario: A version that nobody saw

- **WHEN** a command writes a file, a second one reads it, and a third one writes it again
- **THEN** the read of the second one has an unknown version with the reason `replaced`

#### Scenario: A command that reads and writes one file

- **WHEN** a command writes a file that a tool wrote before, and a hook reports a read of it too
- **THEN** the read has an unknown version with the reason `replaced`

#### Scenario: A command that opens a file for a read and a write

- **WHEN** a hook reports only a write of a file, and the watch reports its open, for example with a `SELECT` or an `INSERT` of SQLite
- **THEN** the command has a read of the file with the reason `open-of-write`

#### Scenario: A database that came with its folder

- **WHEN** a command moves a folder with a database into place, also at a path that an earlier command used and in a folder with no watch, and the next command does a `SELECT` on the database
- **THEN** no fact names the second command as the writer of the database, and that command has a read of it with the reason `open-of-write`

#### Scenario: A command that only writes a script

- **WHEN** a command writes a script and runs no script
- **THEN** its fact names no script, and it has no read of that file

#### Scenario: A script that its command writes again

- **WHEN** one command writes a script, runs it, and writes it again
- **THEN** the command has a read of the script with an unknown version, and no entry says that it read the last bytes

#### Scenario: A program that no hook sees

- **WHEN** a program that no hook sees reads a file, and then the command moves another file over the path
- **THEN** the command has a read of the file with the reason `replaced`
- **AND** the reason is `open-of-write` when a program with a hook writes the file in place of the move

#### Scenario: Two folders that change places

- **WHEN** a command moves a folder away, reads a file of another folder at that path, and moves the first folder back
- **THEN** the read has an unknown version, and so has the read of a later command until somebody writes the file again

#### Scenario: A template and its own files

- **WHEN** a template puts its script and its other files in place, runs the script, and a later act changes only the script
- **THEN** the command has a read of the script and of each other file, each one with the version that the template put there

#### Scenario: A path that was no file

- **WHEN** a command opens a folder that a look found, a file that an earlier command removed, or a new file that it makes itself
- **THEN** its fact has no read of that path

#### Scenario: A path with a NUL

- **WHEN** the capture reports a path with a NUL and other paths
- **THEN** no fact has that path in any spelling, and each other path stays

#### Scenario: A link to a file outside

- **WHEN** a command names a link to a file outside the analysis
- **THEN** the harness opens no file outside, and a read of the link has an unknown version

#### Scenario: A path below too many folders

- **WHEN** the capture reports a path with more than 100 names below the folder of the step
- **THEN** the harness does not look at it, the other paths get their looks, and a read of it has an unknown version

#### Scenario: A disk that does not answer

- **WHEN** a look at a file gives no answer in its time
- **THEN** the step goes on, and a read of that file has an unknown version with the reason `no-answer`

### Requirement: A crash of a step changes none of its facts

The facts of a step MUST be the same after a crash at each place of the step. The registration of a step MUST NOT count as done before its facts are kept. A defect of the facts MUST NOT stop the step. On a host with no log, the harness MUST keep no fact and look at no file, and the durable operations of a step MUST be the same as with a log.

#### Scenario: A crash in the middle of a step

- **WHEN** the process stops after some calls of a step, and a new execution continues the step
- **THEN** the log has the same facts as for a step with no crash

#### Scenario: A crash between a command and its record

- **WHEN** the process stops after a command ended and before its result is stored
- **THEN** the log has one fact for the command, with its files

#### Scenario: A crash after the registration

- **WHEN** the process stops after the facts of a step are kept and before its registration counts as done
- **THEN** the second execution adds no fact

#### Scenario: The harness stops before the facts of a step are kept

- **WHEN** the harness stops while the store does not take the facts of a step
- **THEN** the step has no end, and the next process keeps its facts

#### Scenario: A defect of the facts

- **WHEN** the facts of a step cannot be made
- **THEN** the step completes, and the diagnostics have one error

#### Scenario: A step on a host with no log

- **WHEN** a host with no log runs a step
- **THEN** no fact is stored, the harness looks at no file, and the durable operations of the step are the same as with a log

### Requirement: A long list of facts goes to the store in pages

The harness MUST make the content of a long list of facts one page at a time, and it MUST keep the order of the list.

#### Scenario: A step with many files

- **WHEN** a step gives more facts than one page holds
- **THEN** each fact is kept, in the order of the list

#### Scenario: A fact above the size of a page

- **WHEN** the content of one fact is larger than the limit of a page
- **THEN** the fact is kept, alone in its page
