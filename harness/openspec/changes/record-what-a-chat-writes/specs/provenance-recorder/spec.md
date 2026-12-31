# Spec Delta

## ADDED Requirements

### Requirement: The log has each file that a chat wrote

On a host with a log, each write of a file tool in a chat MUST be an entry with the turn, the call, the person, and the model. The harness MUST keep the fact after the file is in its place and before the call gives its result. A stop of the turn, a move of the call to the background, or the end of its script MUST NOT lose the fact. A nested call of a script MUST have the turn of its script and its own start, and a call of a sub-agent MUST have the turn of the sub-agent.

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

When a file came into the folder of the project and the harness has no fact of it, the log MUST have a gap for the call. This is also true when the host gave a place for some of the files and said nothing of the others. A download that stops before its first file, or whose files the host refused, MUST NOT be a gap.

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

A background call that has no process and that can write files MUST be a gap, kept in the transaction that ends the call. A call of another tool and a call of a sub-agent MUST NOT be a gap. After the harness stopped its recorder, the harness MUST NOT keep an end of a background call that writes files, because the call can have a file with no fact.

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
- **THEN** the call has no end, and the next start gives its gap

## MODIFIED Requirements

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
