## MODIFIED Requirements

### Requirement: The function of the host gives the credential of a thread, also async

`credentialFor` MUST be able to give a promise. The claim of a wake turn, the start of a turn, and the start of a sub-agent child MUST await it, and they MUST put a credential that it gives into the cache of the process. A wake turn MUST ask the host before the cache. When the host gives no credential for a wake, the wake MUST NOT use the cache, and it MUST NOT bring back an entry that the cache lost during the read. A credential that a person puts during the read MUST win over each answer of the host. The cache MUST keep its entry, because the turn of a person can run in the thread. A sync function MUST work as before.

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

## ADDED Requirements

### Requirement: A wake turn with no credential is refused

When a wake turn starts and the host gives no credential, or the read fails, the turn MUST end `failed` with the code `turn_start_refused` before its open. It MUST send no model request, it MUST give no session to a function of the host, and it MUST hold each wake item of the thread for the next turn of a person. The first answer MUST stay for a recovery. The turn of a person MUST start as before.

#### Scenario: The credential ends after the claim

- **GIVEN** a host that gives the credential to the claim of a wake, and none to the start of its turn
- **WHEN** the wake turn starts
- **THEN** the turn ends `failed` with the code `turn_start_refused`, the model gets no request, and the item stays `new` with no wake

#### Scenario: The credential ends after the start

- **GIVEN** a wake turn that started with a credential, and whose process stopped
- **WHEN** the turn recovers, and the host gives none
- **THEN** the turn is not refused

#### Scenario: The read fails after the claim

- **GIVEN** a host whose function throws at the start of the wake turn
- **WHEN** the wake turn starts
- **THEN** the turn ends in the same way
