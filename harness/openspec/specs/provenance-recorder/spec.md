# provenance-recorder Specification

## Purpose
Defines how one fact of the harness becomes one entry of the provenance log of an analysis: its permanent name, its group, its content, and the names of its files. It defines what the log has of a step, and that no secret of a listed form is in a text of the log. It also defines how a fact is kept, gets its number, and reaches the log of the host. At last, it defines the snapshot of the log of a quiet analysis.

## Requirements

### Requirement: A fact has one permanent name

The harness MUST give each fact an `eventId` that depends only on the values that identify the fact. The same fact gives the same `eventId` in each process and at each time. Two different facts of one analysis MUST NOT have one `eventId`, whatever text their ids and paths hold. A free text and the address of a download MUST NOT be a part of an `eventId`, because a reader who guesses the text can compute the name. The name of a download MUST have the position of its request in the call, because two requests can place one version of one file.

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

#### Scenario: Two downloads of one call

- **WHEN** one call downloads two files from two addresses, in two requests
- **THEN** the two facts have two `eventId`s, and no `eventId` depends on an address

#### Scenario: Two requests for one file

- **WHEN** two requests of one call place one version of one file, for example from `x.csv?download=1` and `x.csv?preview=1`
- **THEN** they are two facts with two `eventId`s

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

The harness MUST give a `gap` with the `eventId`, the `scope`, and a reason when a fact can have no entry. A failure of the host, of the kernel, or of a text of the fact MUST NOT throw. A text with half of a surrogate pair MUST get U+FFFD in its place, and it MUST NOT cost the fact. An id or a path with half of a surrogate pair MUST give a gap, because two of them can become one.

#### Scenario: The run id is not a UUID

- **WHEN** a fact names the run `a-b` and the step `c`, and another one the run `a` and the step `b-c`
- **THEN** each one is a gap with the reason `bad-id`, and the two have two `eventId`s

#### Scenario: The kernel refuses the event

- **WHEN** a path is not well-formed Unicode, or the host fails to name the person
- **THEN** the result is a gap with the reason `refused` and the cause

#### Scenario: A call or a turn was cut

- **WHEN** a call that can write files lost its process, also when its turn is gone
- **THEN** the result is a gap with the reason `interrupted`

#### Scenario: A text with half of a character

- **WHEN** a command line, a title, a summary, a setting, or an address of a download has half of a surrogate pair
- **THEN** the fact is an entry, with each filter

#### Scenario: A text that gives an error

- **WHEN** the removal of the secrets of a text throws
- **THEN** the result is a gap with the `eventId` of the fact and the reason `refused`, and the act goes on

### Requirement: A file has one name

An output of a run MUST have the same name for its maker and for each reader, with each spelling of its path, and also when the reader does not know its hash. A file of a chat MUST have the name of its maker for each reader that has the item of the file. Two contents of one path MUST NOT have one name when the hash of the maker, the size of an output or of a file of a chat, or the version of each other file tells them apart. An output of a step that ended, with the size of its item, MUST have the name that its maker gave it, and the read MUST hold the version that the reader received. A file of a step that did not end, and a file that no item names, MUST NOT have the name of the output for a reader outside the step.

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
- **THEN** a reader gives it the version of the host, and two contents of the file have two names
- **AND** no entry says that the run R made it

#### Scenario: A member of a dataset

- **WHEN** a step reads one file of a folder dataset that another step made
- **THEN** the file has the name that its maker gave it

#### Scenario: Somebody changed the output

- **WHEN** the file at the path of an output has another size than the item of the maker, and a reader gets the file or only its first lines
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

The recorder MUST run only when the host gives the log, the signer, the actors, and the filter of the texts. It MUST start after the start of the durable engine and send what an earlier process left. At a stop, it MUST stop after the work that reports facts and before the database connections close. It MUST send the rest for 5 seconds at most, and what is left waits for the next start. After that limit it MUST NOT send an entry to the log and MUST NOT start another signature.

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
- **THEN** the log has the start of the run, whose summary has U+FFFD in the place of the half, and the run goes on to its end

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

A free text of an entry MUST have no secret of a listed form. The free texts are the words of a command, the label, the settings, and the overrides of a template, the plan summary of a run, the title of a report, and the address of a download. The count of the words of a command line MUST stay. An entry MUST NOT have the environment of a command.

The secret words are the ones of the shown tool calls (`tool-call-values`): a name matches when it ends with the word, whatever its case, its `_`, and its `-`. The forms are:

1. Each secret format of `redactSecrets`, also when a blank or a line break splits it, for example an `sk-ant-` key, an AWS key, a GitHub token, a JWT, a `Bearer` token, or a connection string.
2. A private-key block.
3. The password of a URL, in `scheme://user:password@host`. A user with a `/`, a `?`, a `#`, or a blank is not in this form, and neither is a password with a `/`, an `@`, a quote, or a blank.
4. The credential of an option of `curl`, in each of these groups. A new option comes from the manual of `curl`, and not from an example.
   - A user or a certificate, a colon, and a password: `-u user:password`, `-uuser:password`, `--user user:password`, `--user=user:password`, and the same for `--proxy-user`, `--cert`, and `--proxy-cert`.
   - The same for the short options `-U` and `-E`, and `-b name=value` for a cookie. These three count only behind the word `curl` in the text, or in a later word of its command. A `-b` with no `=` names a file.
   - A proxy with a user, `user:password@host`: `-x`, `--proxy`, `--proxy1.0`, `--preproxy`, `--socks4`, `--socks4a`, `--socks5`, and `--socks5-hostname`. The limits of form 3 are true here too, and the user and the password have at most 500 characters each.
   - The whole value: `--oauth2-bearer` and `--httpsig-key`. The names of `--pass`, `--proxy-pass`, `--tlspassword`, `--proxy-tlspassword`, and `--cookie` are secret names (form 5).

   Other programs have the letters of `-U`, `-E`, and `-b` too, for example `bowtie2 -U {input.reads:q}`, `grep -E 'chr1:100'`, and `samtools view -b x.bam`. Behind `curl` in one text, the harness does not know where the command of `curl` ends. Thus a letter of a later program can also cost the rest of the text there. The colon of a web address ends no user. The options can stand on the next line behind a backslash. The options of `curl` with no value can stand before the letter of such an option in one word, for example `-sSfu`. The user can have quotes, and then it can have blanks. The quote can also stand before the option. The option and the user can be two strings of a list, also on two lines. A user in a line has at most 500 characters and no line break.
5. The value of an option with a secret name and one or two dashes, behind a blank, an `=`, or a line that goes on after a backslash. The option and the value can be two strings of a list, also on two lines. A value that starts with `--` is an option and no value. A value has a character that is no blank, no quote, no comma, no `\`, and no `]`.
6. The value of a secret name behind `=`, `==`, `+=`, `:=`, `=>`, `<-`, or `<<-`, with or without blanks around it: a variable, an argument of a function, a parameter of a URL, or an item of a map. The name can be in quotes and in brackets.
7. The value of a secret name behind `:`: a header, a cookie, a field of JSON, or a line of YAML. The name can be in quotes.
8. The value of a setting of a template with a secret name, whatever the value is.

From the start of the first secret on, the rest of the text MUST go, and the marker is at that place. The harness looks for no end of a secret. The start of a secret of the forms 4 to 7 is directly behind its `=`, its arrow, its `:`, or its option.

Each word of a command is a text of its own, thus the other words MUST stay. The next word of an option with a secret name is a value as a whole. The next word of such an option is a user and its password, whatever characters the user has.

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

#### Scenario: A secret in the address of a download

- **WHEN** the address of a download has a password in its query, or a token in its path, and a fact names the download or a read of its file
- **THEN** the entry has the address up to the place of the secret, and then the marker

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

#### Scenario: A list of too many paths

- **WHEN** the capture reports paths with more than 16 Mi characters in total, with the folders that lead to them
- **THEN** the paths at the start of the list get their looks, and a read of each other path has an unknown version

### Requirement: A crash of a step changes none of its facts

The facts of a step MUST be the same after a crash at each place of the step. The registration of a step MUST NOT count as done before its facts are kept. All facts of a step MUST be kept in one transaction, with the word of its reads as the last one. When the log has this word already, also from an execution or an end of the run at the same time, the transaction MUST keep nothing. A fact that the store refuses in each form costs only itself, but no fact of the step stands without the word. A defect of the facts MUST NOT stop the step. On a host with no log, the harness MUST keep no fact and look at no file, and the durable operations of a step MUST be the same as with a log.

#### Scenario: A crash in the middle of a step

- **WHEN** the process stops after some calls of a step, and a new execution continues the step
- **THEN** the log has the same facts as for a step with no crash

#### Scenario: A crash between a command and its record

- **WHEN** the process stops after a command ended and before its result is stored
- **THEN** the log has one fact for the command, with its files

#### Scenario: A crash after the registration

- **WHEN** the process stops after the facts of a step are kept and before its registration counts as done
- **THEN** the second execution adds no fact

#### Scenario: Two executions of one step at one time

- **WHEN** two processes execute one step at one time, and the host gives them different versions of a file
- **THEN** the log has all facts of one execution, and none of the other one

#### Scenario: The end of the run and the facts of a step at one time

- **WHEN** the end of a canceled run says `cut` for a step in an open transaction, and the step keeps its facts
- **THEN** the facts wait for this transaction, and none of them is kept when it commits

#### Scenario: The harness stops before the facts of a step are kept

- **WHEN** the harness stops while the store does not take the facts of a step
- **THEN** the step has no end, and the next process keeps its facts

#### Scenario: The harness stops between two pages

- **WHEN** the harness stops after it wrote a part of the facts of a step
- **THEN** no fact of the step is kept, and the next execution keeps its own list

#### Scenario: A defect of the facts

- **WHEN** the facts of a step cannot be made
- **THEN** the step completes, the diagnostics have one error, and the log says `no-facts` for the reads of the step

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

### Requirement: The record of the host says what a step received

When the registry gives a record of the reads of a step, each file of the record MUST have a fact with its version, its parts, and its digest. A whole read with a digest MUST win over a part. All parts of one file together MUST give the union of their ranges and no digest, and no ranges when two of them have different units. The input of a command MUST have neither the parts nor the digest. When the record has two versions of one file by two paths, and the two reads are one fact, the read MUST have neither, because nobody can add the parts of two versions. This is also true for a read with no name.

The harness MUST examine the form of the record one time, where the record enters. A record with a value of another type, with another unit of its ranges, or with a path outside its index root is no answer.

An entry holds a digest only as `{scheme}:{hex}`. The scheme has lowercase letters, digits, and single hyphens, and the value has 64 to 128 lowercase hex digits. It holds at most 10,000 ranges, and each one has two whole numbers in their order. A digest of another form MUST cost only itself. Ranges of another form MUST cost themselves and the digest, because a digest of unknown ranges says nothing. The read MUST stay in each case.

#### Scenario: Two parts of one file

- **WHEN** the record has two parts of one output by two paths
- **THEN** the log has one read with the union of the parts, and with no digest

#### Scenario: A record of another form

- **WHEN** the record has one correct file, and one with the path `../../etc/x`
- **THEN** the record is no answer, each command has the version that the host gives for its path, and the word of the reads is `no-answer`

#### Scenario: A digest of another form

- **WHEN** the record has a file with the digest `blake3:0a`, and one with a range that ends before it starts
- **THEN** the log has a read of each file with its version, the first one with no digest, and the second one with no ranges and no digest

### Requirement: The log says if the reads of a step are complete

The last fact of a step MUST say `complete` or the first of these reasons that is true:

- the word of a refused record of the host, or `refused` when it is `complete` or no word. A word has at most 64 characters of `a-z`, `_`, and `-`, and a letter at each end
- `no-answer`: a question that the name of a read needs has no answer, or the question if a machine of the step stays. The listing of an index root is such a question only for a file that is absent, and no question to a table is one for a path outside the view that only a command opened
- `end-missing`: the record of the host has no end, or a machine of the step was still there after its release and before the host gave the record
- `disabled`, `truncated`, or `no-frame`: the capture of a command did not start, passed its limit, or gave no list
- `no-host-record`: the host has no record of the reads

#### Scenario: The word of the reads of a step

- **WHEN** the record of the host is complete, and the machine of the step stays after its release
- **THEN** the word is `end-missing`, and not `complete`

#### Scenario: A table that no name needs has no answer

- **WHEN** the record of the host is complete, each file has a version, and the listing of the index root gives no answer
- **THEN** the word is `complete`

### Requirement: The host decides which texts its log keeps

A host with a log MUST give a filter with a version and one rule for each key of a document that can hold a text. The harness MUST apply the filter to each entry before it stores the fact. The harness MUST hold no rule about the texts. A text that no rule keeps MUST be in no part of the stored fact: no value, no name of a record, no `eventId`, and no `scope`. The address of a download is under two keys, and the rule of each key decides alone. Thus an address that only one rule keeps MUST stay under the key of that rule. A rule MUST get a text with no secret of a listed form. The harness MUST NOT start with a filter whose version does not have the form of the kernel. A change of the filter MUST change only the facts that the harness stores after it.

#### Scenario: A host that keeps no text

- **WHEN** the filter leaves out each text, and a fact has a command line, a title, a summary, a setting, or an address of a download
- **THEN** the stored fact has none of these texts, and its entry names the absent keys and the version of the filter
- **AND** it has the paths, the versions, the step, and the exit code

#### Scenario: A host that keeps each text

- **WHEN** the filter keeps each text
- **THEN** the stored fact has each text with no secret of a listed form, and the version of the filter

#### Scenario: Two rules disagree about an address

- **WHEN** the rule of `inflexa:url` leaves an address out, and the rule of `prov:label` keeps it
- **THEN** the source has the address as its label, and it names only `inflexa:url` as absent

#### Scenario: A fact with another text

- **WHEN** two facts differ only in their texts
- **THEN** they have one `eventId`, one `scope`, and the same names of records

#### Scenario: A new filter

- **WHEN** a fact is stored, and a later version of the host with another filter reports the same fact
- **THEN** the first content stays, and the report is no error

#### Scenario: A build with no version

- **WHEN** the version of the filter is empty or has a space
- **THEN** the harness does not start

### Requirement: A command names its script at each place that the log can name

The fact of a command MUST name the script of the command when the first word of the command line that ends like a script is the path of a file, and a hook reports that the command read that file. A word ends like a script when it ends with `.py`, `.R`, `.r`, `.sh`, `.js`, `.ts`, or `.ipynb`. This MUST be true for a file of the own step, of another step, of another analysis, and of the project. The script MUST have the path of the name of its read. A file that the log cannot name MUST NOT be a script. When the script is of another analysis, and the command also read or wrote a file of a different analysis with the same path, no file MUST be the script, and the entry MUST have the path that the capture gave.

The harness divides a shell line at its blanks and reads nothing else of it. Thus it has limits until the sandbox reports the programs and their arguments (inflexa#1407), for example:

- A path in quotes, a path with a `;` behind it, and a relative path behind a `cd` name no script.
- A line with an earlier word that ends like a script, for example `. /opt/env.sh && Rscript de.R`, does not name the later one.
- A line that only reads a script, for example `cat de.R`, names it as its script.

The fact MUST say that the programs of the command are not known until the sandbox reports them. The provenance record for the artifact registry MUST name only a script of its own analysis.

#### Scenario: A script of the project

- **WHEN** a command runs `Rscript /project/{indexRootId}/de.R` and reads a table of the project
- **THEN** the link from the command to `de.R` has the role `script`, and the link to the table has none

#### Scenario: A script of another analysis

- **WHEN** a command runs a script that a step of another analysis made
- **THEN** the link to the script has the role `script`, with the name that the other analysis gave it

#### Scenario: Two analyses with one path

- **WHEN** a command runs `data/de.R` of another analysis, and it also reads or writes `data/de.R` of its own analysis, or reads the one of a third analysis
- **THEN** no link has the role `script`, and the entry has the path of the script as unresolved, with the id of the other analysis

#### Scenario: A script outside the project

- **WHEN** a command runs `/usr/lib/x.py`
- **THEN** its fact names no script

#### Scenario: A word that is no script

- **WHEN** a word of the command line is the path of a script, and no hook reports a read of it
- **THEN** the fact names no script

#### Scenario: A path in quotes

- **WHEN** a command is the shell line `Rscript "/project/{indexRootId}/de.R"`
- **THEN** the fact names no script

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

When a file came into the folder of the project and the harness has no fact of it, the log MUST have a gap for the call. A file that is in its place before the download moves it counts too, because an earlier run of the call can have moved it. A conflict at one file MUST NOT end the look at the places of the others. A place that the harness cannot examine MUST be a gap, because the file there can be the one of an earlier run. When the host gave a place for some of the files and said nothing of the others, the gap MUST be kept before the entry of the placed files. A download whose transfer fails, that can make no folder for its first file after it examined each place, or whose files the host refused, MUST NOT be a gap.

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

- **WHEN** a download examined the place of each file, and it cannot make the folder of its first file
- **THEN** the log has no gap

#### Scenario: An unreadable file after an earlier run

- **WHEN** the process stopped after files of a download came into the project, and the second run cannot read the file at the path of the first or of the second one
- **THEN** the log has a gap for the call

#### Scenario: A conflict after an earlier run

- **WHEN** the process stopped after files of a download came into the project, and the second run finds another file at the path of the first or of the second one
- **THEN** the log has a gap for the call

### Requirement: The log has the start of a session

On a host with a log, the start of a conversation MUST be an entry when the conversation has a turn, also when the host made the conversation. It MUST have the person of the conversation and the time of its start. The start of a report session MUST be an entry with its parent and its model, and it MUST be kept in the transaction that makes the session. A thread of an agent is no session.

#### Scenario: Two turns of one conversation

- **WHEN** a conversation gets two turns
- **THEN** the log has its start one time, with the time of the conversation and not of the turn

#### Scenario: A conversation of the host

- **WHEN** the host makes a conversation with its own store, and then a person opens a turn in it
- **THEN** the log has the start of the conversation

#### Scenario: A conversation that only a run wakes

- **WHEN** a notification starts a turn in a conversation whose start the log does not have
- **THEN** the log has the start of the conversation

#### Scenario: A report session that rolls back

- **WHEN** the transaction that makes a report session rolls back
- **THEN** the log has no start of it

#### Scenario: A thread of a planner

- **WHEN** a chat starts a planner
- **THEN** the log has no start of a session for the thread of the planner

#### Scenario: A report session from before the log

- **WHEN** a report session has no start in the log, and a person opens a turn in it
- **THEN** the log has no start of it, because nobody knows its model

### Requirement: A call that lost its process is a gap

A background call that has no process and that can write files MUST be a gap, kept in the transaction that ends the call. A call of another tool and a call of a sub-agent MUST NOT be a gap. When a background call that writes files ends after the harness stopped its recorder, the harness MUST NOT keep its end or its long output. The call can have a file with no fact, and nobody can read an output with no end. A call that ended before kept its facts before its result, thus the harness can still write its end.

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
