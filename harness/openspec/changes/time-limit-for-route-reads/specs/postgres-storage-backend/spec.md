## ADDED Requirements

### Requirement: A host can bound the time of its reads

The harness SHALL give a handle over the app pool that a host gives to its reads, with a time limit that the host states. The database SHALL stop each statement of the handle that passes the limit, and the read SHALL give a failure that names the read. The app pool itself SHALL have no time limit for a statement, because the migrations, the workflows, and the writes use it.

#### Scenario: A slow read ends

- **GIVEN** a handle with a limit of 200 ms
- **WHEN** a read runs for 5 s
- **THEN** the read fails after about 200 ms, and its error names the read and the statement timeout

#### Scenario: Parallel reads

- **WHEN** a caller starts two reads at the same time
- **THEN** each read has its own connection, and one slow read does not stop the other one

#### Scenario: A limit that is no valid time

- **WHEN** a host makes a handle with a limit that is no whole number of milliseconds from 1 to 2,147,483,647
- **THEN** the harness throws, and the host gets no handle

### Requirement: The handle for the reads leaves the app pool clean

The handle MUST take its connections from the app pool, and it MUST give each connection back with no limit and no open transaction. The handle MUST refuse a statement that writes, and a transaction of the caller.

#### Scenario: The pool stays usable after a slow read

- **GIVEN** an app pool with one connection, and a read that passed the limit
- **WHEN** a caller of the pool runs a statement that is longer than the limit
- **THEN** the statement gets the connection, and it completes

#### Scenario: A write through the handle

- **WHEN** a caller sends an `INSERT` through the handle, or opens a transaction with it
- **THEN** the call fails, and the database holds no new row
