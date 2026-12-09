# Spec Delta

## ADDED Requirements

### Requirement: Only the owner of a thread opens a turn or queues a message

`ChatTurns.open` MUST refuse a session whose `identity.user` is not the `user_id` of the thread, with the result `not_thread_owner`. The refusal MUST come before the open writes an inbox item, a claim, or a row. Thus a turn never takes a message of a person who is not the owner. A thread with no `user_id` MUST take the user of the first open as its owner. No migration MUST fill the owner of an existing thread.

#### Scenario: A collaborator sends into a thread of a different person

- **GIVEN** a thread that `u1` owns, with a turn that runs
- **WHEN** a host opens a turn on that thread with a session of `u2`
- **THEN** the result is `not_thread_owner`, the inbox of the thread holds no new item, and the running turn takes nothing

#### Scenario: A thread with no owner

- **GIVEN** a thread with no `user_id`
- **WHEN** a host opens a turn on it with a session of `u1`
- **THEN** the thread gets `u1` as its `user_id`, and the turn starts

## MODIFIED Requirements

### Requirement: The open of a turn records the person of the turn

The open of a turn MUST record the `identity.user` of its session as the person of the turn. When the open makes an absent thread, the new thread MUST get that user as its `user_id`. An existing thread MUST keep its `user_id`, and only that user can open a turn on it.

The claim of the thread MUST write the user of the turn to `active_turn_user_id` of the thread, in the same update that writes `active_turn_id`. A claim that replaces a holder MUST replace its user too. The release of the thread MUST clear the two values together. A versioned migration MUST add the column, and a row that the migration finds MUST keep a null value.

A report session thread that a turn spawns MUST get the user of the session of the turn as its `user_id`.

#### Scenario: A new thread names the person of its first turn

- **GIVEN** no thread with the id of the turn
- **WHEN** a host opens a turn on that id with a session whose `identity.user` is `u1`
- **THEN** the new thread has `userId` `u1`

#### Scenario: A turn of a second person keeps the person of the thread

- **GIVEN** a thread that `u1` opened
- **WHEN** a host opens a turn on it with a session of `u2`
- **THEN** the open gives `not_thread_owner`, and the thread keeps `userId` `u1`

#### Scenario: The release clears the user of the turn

- **GIVEN** a turn of `u1` that holds its thread
- **WHEN** the turn ends and releases the thread
- **THEN** the thread holds no active turn id and no active turn user
