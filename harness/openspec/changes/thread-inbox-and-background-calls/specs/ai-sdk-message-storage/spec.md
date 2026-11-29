# Spec Delta

## MODIFIED Requirements

### Requirement: A host-authored synthetic message opens no turn

A synthetic message authored by a host SHALL be subject to exactly the same turn-boundary
exclusions as one synthesized by the loop. It SHALL NOT be read as the start of a
conversation turn by any reader: not the turn grouping used for display paging, not the
token-window snapping, and not the tail-retraction cut point. The existing TypeScript
predicate and its SQL twin SHALL remain the single definition of that exclusion and SHALL
NOT be duplicated or relaxed.

Because such a message opens no turn, it belongs to the turn that precedes it, and a
tail-retraction that removes that turn SHALL remove the synthetic message with it. This is
the accepted consequence of the exclusion, not a defect: the alternative — letting the
message open a turn — would split one turn in two for the token window and hand retraction
a mid-turn cut point, which is the failure the marker exists to prevent.

A synthetic message that carries the turn-start marker is the exception. It opens the turn that it starts (see the harness-thread-history capability). A wake turn starts with such a row.

#### Scenario: A host-appended notice does not split a turn

- **GIVEN** a completed exchange of one user message and one assistant reply
- **WHEN** a host appends a synthetic message after it
- **THEN** the thread still reads as one turn for display paging and for the token window

#### Scenario: Retracting the enclosing turn removes the notice with it

- **GIVEN** a turn followed by a host-appended synthetic message and no later user message
- **WHEN** the last turn is retracted
- **THEN** the turn and the synthetic message are both removed, and the thread returns to the state it held before that turn

#### Scenario: A later turn insulates the notice from retraction

- **GIVEN** a host-appended synthetic message followed by a genuine user message and its reply
- **WHEN** the last turn is retracted
- **THEN** only that later turn is removed and the synthetic message remains

#### Scenario: A marked synthetic row opens a turn

- **GIVEN** a closed user turn, and then a synthetic row with the turn-start marker and the origin `notification`
- **WHEN** the thread is paged
- **THEN** the synthetic row starts a second turn

## ADDED Requirements

### Requirement: The turn-start marker and the inbox item are keys of the harness namespace

The harness MUST mark the first row of a turn with a turn-start key in its `providerOptions` namespace. The key MUST hold the origin of the turn. A row that holds a rendered notification item MUST carry the synthetic marker, the kind, and the id of the item in the same namespace. A later user message of a turn is stored as a user row with its author and the id of its item, and it MUST NOT carry the synthetic marker. Thus the display can show the item as a notification, and a retry never stores the same item two times.

#### Scenario: The first row carries the origin

- **WHEN** a user turn stores its opening
- **THEN** the user row carries the turn-start key with the origin `user`, and no later row of the turn carries the key

#### Scenario: A rendered item carries its id

- **WHEN** a turn stores a round that holds a `call.done` item
- **THEN** the row of the item carries the synthetic marker, the kind `call.done`, and the id of the item
