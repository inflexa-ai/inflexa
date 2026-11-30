# Spec Delta

## ADDED Requirements

### Requirement: A returned or withdrawn item records its cause

An item that a stop returns to the inbox MUST keep the time of the return, thus a reader gives its state as `returned`. A withdrawn item MUST keep the cause of the withdraw: a stop, the host, a refused start, or a failed open. A resend of a withdrawn message MUST give the cause as its failure.

#### Scenario: A resend after a withdraw of the host

- **GIVEN** a queued message that the host withdrew
- **WHEN** the host opens the same message again
- **THEN** the result is `prepare_failed` with the cause that the host withdrew the message
