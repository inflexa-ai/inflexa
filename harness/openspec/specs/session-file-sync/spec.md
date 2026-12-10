# session-file-sync Specification

## Purpose
A chat thread and a report session write files outside a run. A host that keeps the files of an analysis in its own store gets each such file, with its bytes and its owner, through one optional notice.

## Requirements

### Requirement: A file of a session reaches the file sync of the host

The harness MUST declare an optional notice `syncSessionFile` on `CoreRuntimeDeps`. Each file that a chat thread or a report session writes outside a run MUST reach it with the session of the tool call, its analysis-relative path, its hash, its size, its exact bytes, and its owner. The call MUST run inside the tool step of the write, thus a step that runs again calls it again with the same file. A failed notice MUST go to the log, and the write MUST stay done.

#### Scenario: No hook

- **WHEN** no `syncSessionFile` is bound
- **THEN** each write lands in the workspace tree, each session write but a clone copy lands in the artifact ledger, and nothing else changes

### Requirement: The owner of a session file is the thread or the analysis

The owner MUST be the thread for a script and a derived file of the scratch directory of the session, and for a derived table of a report session. The owner MUST be the analysis for a `write_file` or `edit_file` write of the conversation agent, because such a path is anywhere in the analysis tree.

#### Scenario: A derived file of a script

- **GIVEN** a bound `syncSessionFile`
- **WHEN** a script of the thread `thread-1` writes `top.csv`
- **THEN** the hook receives the saved script and `conversation-sessions/thread-1/derived/top.csv`, each owned by the thread `thread-1`, with its bytes

#### Scenario: A write of write_file

- **GIVEN** a bound `syncSessionFile`
- **WHEN** the conversation agent writes `notes/summary.md`
- **THEN** the hook receives `notes/summary.md` owned by the analysis, with its bytes

### Requirement: Each session file has a ledger row

In the runtime that `assembleCoreRuntime` builds, each file that a chat thread or a report session writes MUST get a row in the artifact ledger, also when the host binds no notice. These are the scripts and the derived files of `run_script`, the derived tables of `write_derived`, and the files of `write_file` and `edit_file`. A GitHub clone copy is an import that the threads of the analysis share. It MUST reach the notice of the host and MUST NOT get a row. The row MUST have the role `step_output`, no run, no step, the hash and the size of the write, and the owner of the write: `owner_kind` `thread` with the thread id as `owner_id`, or `owner_kind` `analysis` with no `owner_id`. These are the owner values that the notice of the host receives. A write again of a session path MUST update the hash, the size, and the owner, and it MUST keep the first `created_at`. A session write of a path that a run row holds MUST NOT change that row. A failed ledger write MUST go to the log, the file write MUST stay done, and the notice of the host MUST still run.

#### Scenario: A script of a conversation

- **GIVEN** no bound `syncSessionFile`
- **WHEN** a script of the thread `thread-1` writes `top.csv`
- **THEN** the ledger holds `conversation-sessions/thread-1/derived/top.csv` with the role `step_output`, no run, and the owner thread `thread-1`

#### Scenario: A write of write_file is owned by the analysis

- **WHEN** the conversation agent of the thread `thread-1` writes `notes/summary.md`
- **THEN** the ledger row of `notes/summary.md` has the owner `analysis` and no owner id, the same owner as the notice of the host receives

#### Scenario: A clone copy gets no row

- **GIVEN** a bound `syncSessionFile`
- **WHEN** the GitHub clone copies `imports/github/acme/tools@abc123/README.md`
- **THEN** the hook receives the file, and the ledger holds no row of that path

#### Scenario: The notice of the host still runs

- **GIVEN** a bound `syncSessionFile` and a ledger write that fails
- **WHEN** a session writes a file
- **THEN** the hook receives the file, the failure goes to the log, and the file stays on disk

#### Scenario: A write again of the same bytes gives the notice again

- **GIVEN** a derived file of a session whose first notice did not land
- **WHEN** the step of the script or the call of `write_derived` runs again and finds the same bytes
- **THEN** the notice receives the file again, with the same owner, and the ledger row has the hash of those bytes

#### Scenario: A run row keeps its run

- **GIVEN** a run row of `runs/r1/s1/output/a.csv`
- **WHEN** a session writes the same path
- **THEN** the row does not change: it keeps the run `r1`, the step `s1`, the owner `run`, its hash, and its size
