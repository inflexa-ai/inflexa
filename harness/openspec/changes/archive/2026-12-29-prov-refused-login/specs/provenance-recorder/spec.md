## MODIFIED Requirements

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
