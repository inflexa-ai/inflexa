# Spec Delta

## ADDED Requirements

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

Outside a transaction, a caller MUST wait while the database is away, or while it answers with an error that a later try can pass. It MUST NOT wait for any other error. An error with which the server ends or refuses a session says nothing about a fact, thus it MUST be a reason to wait. A stop of the harness MUST end the wait, and the caller MUST get an error when not all of its facts are kept.

#### Scenario: The database is away for a moment

- **WHEN** the database refuses three connections, and then answers
- **THEN** the caller continues after the fact is kept

#### Scenario: The server refuses the login for a moment

- **WHEN** the server refuses the connections of the role of the harness, and then accepts them
- **THEN** the caller continues after the fact is kept, and the fact is no gap

#### Scenario: The harness stops during the wait

- **WHEN** the harness stops while a caller waits for the database
- **THEN** the caller gets an error, and no row is stored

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

The recorder MUST send each kept fact to the log of the host, signed, in the order in which the facts were kept. It MUST send again after an answer that got lost, and the entry MUST then be the same one. When the host does not answer, or answers that a later try can pass, the facts MUST wait, and no run, chat, or report sees it. An analysis whose facts wait MUST NOT stop the facts of another one. The other one can wait for the time limit of a request, when more analyses than the recorder sends at one time have a log that hangs. The harness MUST make no request to a host in a transaction.

#### Scenario: The answer of the log gets lost

- **WHEN** the log takes the entries, and the recorder gets no answer
- **THEN** the recorder sends them again, and the log has each one time

#### Scenario: The log of one analysis is away

- **WHEN** the log gives no answer for the analysis A, and it answers for B
- **THEN** the log has the facts of B, and the ones of A wait

#### Scenario: A large fact

- **WHEN** the content of a fact is larger than one entry
- **THEN** each part is an entry with the number of the fact, and the document has the full content

### Requirement: An entry that the log refuses becomes a gap

When the log refuses one entry for a defect of that entry, the recorder MUST send a `gap` in its place, with a reason, and it MUST keep the content of the fact in the store. Each other entry MUST reach the log. A `gap` that the log has already MUST end the work on the fact.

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
