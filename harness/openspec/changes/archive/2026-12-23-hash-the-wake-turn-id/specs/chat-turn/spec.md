## MODIFIED Requirements

### Requirement: The turn record names its turn

The record of a turn in `cortex_thread_turns` MUST hold the id of the turn workflow from its open. A record stored before this change has no turn id. A thread reader starts at the turn in flight or at the next turn, thus it never yields such a record.

#### Scenario: The record of a wake turn

- **WHEN** the wake turn of an item opens
- **THEN** its turn record holds the turn id and the origin `notification`
