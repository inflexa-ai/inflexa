# Spec Delta

## ADDED Requirements

### Requirement: The host names the message, and the open gives a disposition

`ChatTurns.open` MUST take the id of the user message from the host, and it MUST use it as the id of the inbox item. A second open with the same id MUST change nothing, and it MUST give the same result as the first one. The result `started` and the result `queued` MUST both carry the turn id and the item id. The host answers its client with the message id, the turn id, and the disposition, and it gives no stream.

#### Scenario: A resend is a no-op

- **GIVEN** an open with the message id `m-1` that gave `started`
- **WHEN** the host opens again with `m-1` and the same text
- **THEN** the result is `started` with the same turn id, and the thread holds one item `m-1`

#### Scenario: A queued open names its item

- **GIVEN** a running turn
- **WHEN** the host opens with the message id `m-2`
- **THEN** the result is `queued` with the running turn id and the item id `m-2`

### Requirement: The turn record names its turn

The record of a turn in `cortex_thread_turns` MUST hold the id of the turn workflow from its open. A record stored before this change has no turn id, and a thread reader MUST give its frames from the stored display.

#### Scenario: The record of a wake turn

- **WHEN** the turn `notify-<itemId>` opens
- **THEN** its turn record holds the turn id and the origin `notification`
