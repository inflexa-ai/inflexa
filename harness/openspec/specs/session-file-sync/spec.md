# session-file-sync Specification

## Purpose
A chat thread and a report session write files outside a run, and the run agent writes the synthesis of its run. A host that keeps the files of an analysis in its own store gets each such file, with its bytes and its owner, through one optional notice.

## Requirements

### Requirement: A file of a session reaches the file sync of the host

The harness MUST declare an optional notice `syncSessionFile` on `CoreRuntimeDeps`. Each file that a chat thread or a report session writes outside a run MUST reach it with the session of the tool call, its analysis-relative path, its hash, its size, its exact bytes, and its owner. The call MUST run inside the tool step of the write, thus a step that runs again calls it again with the same file. A script of a report session does not run again after the record of its derived table landed, thus the call for a derived table MUST end before its record lands. A failed notice MUST go to the log, and the write MUST stay done.

#### Scenario: No hook

- **WHEN** no `syncSessionFile` is bound
- **THEN** each write lands in the workspace tree, each session write but a clone copy lands in the artifact ledger, and nothing else changes

#### Scenario: The host stops after a derived table

- **GIVEN** a script of a report session that derives a table
- **WHEN** the host stops after the record of the table landed
- **THEN** the hook received the table

### Requirement: The synthesis of a run reaches the file sync of the host

The `synthesis.json` that the run agent keeps MUST reach `syncSessionFile`, with the session of the run, its path, its hash, its size, its exact bytes, and the run as its owner. The call MUST come directly after the file and its item land, and before the embedding call of its note. Thus a cancel in the embedding call loses no synthesis at the host. The notice MUST NOT write an item of a session for the file.

#### Scenario: The host has the synthesis before the embedding call

- **GIVEN** a bound `syncSessionFile`
- **WHEN** the run agent of the run `r1` submits an accepted synthesis
- **THEN** the hook receives `runs/r1/synthesis.json` owned by the run `r1`, with its bytes, before the embedding call starts

### Requirement: The owner of a session file is its thread

The owner that the notice receives MUST be the thread of the session, for each file that a session writes, wherever its path is in the analysis tree. A write of `write_file` or `edit_file` in a session with no thread MUST fail before it lands a byte. A search of each chat of the analysis MUST find the item of the file.

#### Scenario: A derived file of a script

- **GIVEN** a bound `syncSessionFile`
- **WHEN** a script of the thread `thread-1` writes `top.csv`
- **THEN** the hook receives the saved script and `conversation-sessions/thread-1/derived/top.csv`, each owned by the thread `thread-1`, with its bytes

#### Scenario: A write of write_file

- **GIVEN** a bound `syncSessionFile`
- **WHEN** the conversation agent of the thread `thread-1` writes `notes/summary.md`
- **THEN** the hook receives `notes/summary.md` owned by the thread `thread-1`, with its bytes

#### Scenario: Another chat finds the file

- **GIVEN** a table `notes/top.csv` that the thread `thread-1` wrote
- **WHEN** the agent of the thread `thread-2` of the same analysis searches for a column name of it
- **THEN** a hit gives `notes/top.csv`

#### Scenario: A session with no thread writes nothing

- **WHEN** `write_file` runs in a session with no thread
- **THEN** the call fails, and no file is written

### Requirement: Each file that a session writes has an item

In the runtime that `assembleCoreRuntime` builds, each file that a chat thread or a report session writes MUST get an item, also when the host binds no notice. These are the scripts and the derived files of `run_script`, the derived tables of `write_derived`, and the files of `write_file` and `edit_file`. A downloaded file is a file of the project and not of the session: it MUST NOT reach the notice and MUST NOT get an item of the analysis. The item MUST have the hash and the size of the write, and the origin of the write: the thread. This is the owner that the notice of the host receives. A write again of a session path MUST update the hash, the size, the columns, and the origin, and it MUST keep the time of the first write. A session write of a path that an item of a step holds MUST NOT change that item. A failed write of an item MUST go to the log, the file write MUST stay done, and the notice of the host MUST still run.

#### Scenario: A script of a conversation

- **GIVEN** no bound `syncSessionFile`
- **WHEN** a script of the thread `thread-1` writes `top.csv`
- **THEN** the item `conversation-sessions/thread-1/derived/top.csv` has the origin thread `thread-1`

#### Scenario: A write of write_file is owned by the analysis

- **WHEN** the conversation agent of the thread `thread-1` writes `notes/summary.md`
- **THEN** the item of `notes/summary.md` has the origin thread `thread-1`, the same owner as the notice of the host receives

#### Scenario: A download gets no item of the analysis

- **GIVEN** a bound `syncSessionFile`
- **WHEN** a `download` call completes a file
- **THEN** the hook receives nothing, and the analysis has no item of that path

#### Scenario: The notice of the host still runs

- **GIVEN** a bound `syncSessionFile` and a write of an item that fails
- **WHEN** a session writes a file
- **THEN** the hook receives the file, the failure goes to the log, and the file stays on disk

#### Scenario: A write again of the same bytes gives the notice again

- **GIVEN** a derived file of a session whose first notice did not land
- **WHEN** the step of the script runs again and finds the same bytes
- **THEN** the notice receives the file again, with the same owner, and the item has the hash of those bytes

#### Scenario: An item of a step keeps its run

- **GIVEN** an item of step `s1` of run `r1` at `runs/r1/s1/output/a.csv`
- **WHEN** a session writes the same path
- **THEN** the item does not change

### Requirement: The item of a session file keeps the thread of its first write

The insert of the item of a session file MUST record the thread of the write as the first thread. A later write of the path MUST NOT change it, also when a different thread wrote it. Thus the first thread and the time of the first write name one write. A versioned migration MUST add the value, and a row that the migration finds MUST keep none.

#### Scenario: Two chats write one path

- **GIVEN** a file `notes/a.md` that the thread `t1` wrote
- **WHEN** the thread `t2` writes `notes/a.md`
- **THEN** the item has the origin thread `t2`, the first thread `t1`, and the time of the first write
