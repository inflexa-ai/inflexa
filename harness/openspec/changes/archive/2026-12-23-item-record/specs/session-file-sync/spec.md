# Spec Delta

## ADDED Requirements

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
- **WHEN** the step of the script or the call of `write_derived` runs again and finds the same bytes
- **THEN** the notice receives the file again, with the same owner, and the item has the hash of those bytes

#### Scenario: An item of a step keeps its run

- **GIVEN** an item of step `s1` of run `r1` at `runs/r1/s1/output/a.csv`
- **WHEN** a session writes the same path
- **THEN** the item does not change

## REMOVED Requirements

### Requirement: The owner of a session file is the thread or the analysis
**Reason**: A host stores a file outside a run for its thread, thus a file of the analysis cannot be stored.
**Migration**: See the requirement "The owner of a session file is its thread".

### Requirement: Each file that a session writes has a ledger row
**Reason**: The item record changes what it states.
**Migration**: See the requirement "Each file that a session writes has an item".
