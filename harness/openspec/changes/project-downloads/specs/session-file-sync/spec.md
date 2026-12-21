## ADDED Requirements

### Requirement: Each file that a session writes has a ledger row

In the runtime that `assembleCoreRuntime` builds, each file that a chat thread or a report session writes MUST get a row in the artifact ledger, also when the host binds no notice. These are the scripts and the derived files of `run_script`, the derived tables of `write_derived`, and the files of `write_file` and `edit_file`. A downloaded file is a file of the project and not of the session: it MUST NOT reach the notice and MUST NOT get a row. The row MUST have the role `step_output`, no run, no step, the hash and the size of the write, and the owner of the write: `owner_kind` `thread` with the thread id as `owner_id`, or `owner_kind` `analysis` with no `owner_id`. These are the owner values that the notice of the host receives. A write again of a session path MUST update the hash, the size, and the owner, and it MUST keep the first `created_at`. A session write of a path that a run row holds MUST NOT change that row. A failed ledger write MUST go to the log, the file write MUST stay done, and the notice of the host MUST still run.

#### Scenario: A script of a conversation

- **GIVEN** no bound `syncSessionFile`
- **WHEN** a script of the thread `thread-1` writes `top.csv`
- **THEN** the ledger holds `conversation-sessions/thread-1/derived/top.csv` with the role `step_output`, no run, and the owner thread `thread-1`

#### Scenario: A write of write_file is owned by the analysis

- **WHEN** the conversation agent of the thread `thread-1` writes `notes/summary.md`
- **THEN** the ledger row of `notes/summary.md` has the owner `analysis` and no owner id, the same owner as the notice of the host receives

#### Scenario: A download gets no row

- **GIVEN** a bound `syncSessionFile`
- **WHEN** a `download` call completes a file
- **THEN** the hook receives nothing, and the ledger holds no row of that path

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

## REMOVED Requirements

### Requirement: Each session file has a ledger row

**Reason**: "Each file that a session writes has a ledger row" replaces it. A download is not a session file.
**Migration**: None.
