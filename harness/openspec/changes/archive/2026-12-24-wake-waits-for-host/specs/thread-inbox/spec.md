## MODIFIED Requirements

### Requirement: A wake reads the credential before it starts a turn

Before a claim starts a wake turn, it MUST read the credential of the thread from the host. With no credential, the claim MUST start no turn, the item MUST stay `new`, and the thread MUST report that it waits for a person. A later user turn takes the item.

An outage of the host is not an answer. When the host does not answer, the thread MUST NOT report that it waits for a person, and the item MUST keep its wake flag until a turn takes it. The wake MUST go on by itself after the outage. During the outage it MUST do no work, also when the process holds a credential of the thread.

#### Scenario: No credential, no turn

- **GIVEN** a host whose credential function gives nothing for the thread
- **WHEN** an item with the wake flag arrives on the free thread
- **THEN** no turn starts, the item stays `new`, and the list of the work shows the thread as waiting for a person

#### Scenario: The user comes back

- **GIVEN** an item that waits because the thread had no credential
- **WHEN** a person sends a message
- **THEN** the user turn takes the waiting item with the message

#### Scenario: An outage at the wake

- **GIVEN** a host whose credential function meets an outage
- **WHEN** an item with the wake flag arrives on the free thread, and the host answers later
- **THEN** the thread does not wait for a person, and the turn takes the item after the outage with no act of a person

#### Scenario: The host gives no credential after the outage

- **GIVEN** a wake that waits for the end of an outage
- **WHEN** the host answers that the thread has no credential
- **THEN** the turn makes no model request, the item stays `new`, and the thread waits for a person
