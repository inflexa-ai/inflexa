# provenance-recorder Specification

## Purpose
Defines how one fact of the harness becomes one entry of the provenance log of an analysis: its permanent name, its group, its content, and the names of its files.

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
