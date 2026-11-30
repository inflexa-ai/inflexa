# Spec Delta

## ADDED Requirements

### Requirement: A host interrupts a model request for a queued message

`ChatTurns.interrupt(turnId)` MUST stop the model request in flight of the turn at any point before its first tool call, when the inbox of the thread holds a new item. The turn MUST take the items, and it MUST send the request again with them in the same recorded model step. The tools of the turn MUST continue.

#### Scenario: Send now during a reply

- **GIVEN** a turn whose model request streams text, and a message that `open` queued
- **WHEN** the host interrupts the turn
- **THEN** the provider gets a second request with the message, and the turn records one model step

#### Scenario: Nothing to send

- **GIVEN** a turn whose model request streams text, and an inbox with no new item
- **WHEN** the host interrupts the turn
- **THEN** the result is `no_request`, and the request continues

#### Scenario: A turn of a different process

- **GIVEN** a turn that a different process runs, and a message that `open` queued
- **WHEN** the host interrupts the turn
- **THEN** the result is `sent`, and the turn of the other process decides

#### Scenario: An ended turn

- **WHEN** the host interrupts a turn that does not run
- **THEN** the result is `not_found`

### Requirement: An interrupt removes the text of the stopped request

The text of a request that an interrupt stopped MUST go from the stream of the turn with a `text-superseded` frame, and from the stored reply. With no interrupt, a message reaches a request only before its first output part, or at the next step boundary.

#### Scenario: The stored reply after an interrupt

- **GIVEN** a request that streamed text, and an interrupt
- **WHEN** the turn ends
- **THEN** the stream removes the first text, and the stored reply holds only the text of the request after the interrupt
