## MODIFIED Requirements

### Requirement: The host refuses the start of a turn with a hook

The process that runs a turn MUST call the hook `onTurnStarted` of the host with the analysis, the thread, the turn, and the origin, before the first model request of the turn. A recovery of the turn in another process MUST call it again, and it MUST take the answer of the first call. A throw of the first call MUST fail the turn before its open with the code `turn_start_refused`. The turn MUST write no row, it MUST withdraw the message of a person, and it MUST hold each wake item of the thread.

An outage of the host in the hook is no refusal. The turn MUST wait in place, and it MUST call the hook again until the host answers. A stop of the turn in that wait MUST act as a stop during the read of the credential.

#### Scenario: A refused turn

- **GIVEN** a hook that throws
- **WHEN** a person opens a turn
- **THEN** the turn ends `failed` with the code `turn_start_refused`, it has no turn record, and its message is withdrawn

#### Scenario: A recovery calls the hook again

- **GIVEN** a turn whose process stops after a tool step
- **WHEN** a recovery runs the turn
- **THEN** the hook ran at least two times for the turn, and the turn ends `done`

#### Scenario: An outage in the hook

- **GIVEN** a hook that meets an outage at its first call and passes at its second call
- **WHEN** a person opens a turn
- **THEN** the turn ends `done`, and its message is not withdrawn

#### Scenario: A stop during the outage of the hook

- **GIVEN** a turn of a person that waits because the hook meets an outage
- **WHEN** the person stops the turn
- **THEN** the turn ends `aborted` with no model request, and its message is withdrawn

### Requirement: The function of the host gives the credential of a thread, also async

`credentialFor` MUST be able to give a promise. The claim of a wake turn, the start of a turn, and the start of a sub-agent child MUST await it, and they MUST put a credential that it gives into the cache of the process. A wake turn MUST ask the host before the cache. When the host gives no credential for a wake, the wake MUST NOT use the cache, and it MUST NOT bring back an entry that the cache lost during the read. A credential that a person puts during the read MUST win over each answer of the host. The cache MUST keep its entry, because the turn of a person can run in the thread. A sync function MUST work as before.

When the function meets an outage of the host at the start of a turn, the turn MUST wait and ask again until the host answers. Before the answer it MUST make no model request, write no row of the conversation, and call no start hook. The wait is a wait in place (`work-pause`), and it is a part of the read: a credential that a person puts during the wait wins, also when the host still does not answer. A sub-agent child that meets the outage MUST wait in the same way before its first model request. A stop of a turn that waits before its open MUST end the turn with no record of the turn. It MUST withdraw the message of a person that the turn did not take, and the items of a wake MUST wait for the next turn of a person. Each other failure of the function counts as no credential.

#### Scenario: An async credential

- **GIVEN** a function of the host that gives the credential after 10 ms
- **WHEN** a wake item starts a turn
- **THEN** the turn runs, and a function that gives no credential leaves the thread waiting for a person

#### Scenario: The host took the credential away

- **GIVEN** a process that holds the credential of the last open of a thread, and a host that gives none for the thread
- **WHEN** an item with the wake flag arrives
- **THEN** no turn starts, the thread waits for a person, and the process still holds the credential of the open

#### Scenario: A person opens the thread during the read

- **GIVEN** a host that gives no credential for a thread
- **WHEN** a person puts a credential while the wake reads
- **THEN** the wake turn starts with that credential

#### Scenario: An outage after the claim

- **GIVEN** a wake turn that started, and a process that holds an earlier credential of the thread
- **WHEN** the function of the host meets an outage two times and then gives a credential
- **THEN** the turn ends `done`, and its model request carries the credential of the last answer

#### Scenario: A person puts a credential during the outage

- **GIVEN** a wake turn that waits for the credential function
- **WHEN** a person puts a credential for the thread, and the host still does not answer
- **THEN** the turn goes on with the credential of the person

#### Scenario: A stop during the outage

- **GIVEN** a wake turn that waits for the credential function, and a thread with two items
- **WHEN** a person stops the turn
- **THEN** the turn ends with no model request, no other turn starts, and the two items wait for the next turn of a person

#### Scenario: A stop of an open turn during an outage

- **GIVEN** a turn that was open before its process stopped, and whose recovery waits for the credential function
- **WHEN** a person stops the turn
- **THEN** the record of the turn is `aborted`, as for each stop of an open turn, and the recovery builds no agent

#### Scenario: A restart during the outage

- **GIVEN** a turn of a person that stopped with its process
- **WHEN** a recovery runs the turn while the host does not answer, and the host answers later
- **THEN** the turn ends `done` with no resume of a person

#### Scenario: A child during an outage

- **GIVEN** a sub-agent child whose process holds no credential of the thread
- **WHEN** the function of the host meets an outage and then gives a credential
- **THEN** the child sends its model request, and no person resumes it
