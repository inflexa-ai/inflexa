## ADDED Requirements

### Requirement: The store resolves the conversation of one person in one analysis

`ThreadStore` MUST give `resolveConversationThread(analysisId, userId)`. It MUST give the newest live thread of the type `conversation` of that person in that analysis, by the update time. When no such thread exists, the store MUST make a new `conversation` thread for that person in that analysis, with a new random id, and give it. Concurrent calls for one pair MUST make at most one thread at the isolation level READ COMMITTED, the Postgres default.

#### Scenario: The first call makes the thread

- **GIVEN** an analysis with no thread of `u1`
- **WHEN** `resolveConversationThread` runs for the analysis and `u1`
- **THEN** the store gives a new `conversation` thread with the user `u1`

#### Scenario: A second call gives the same thread

- **GIVEN** a thread that `resolveConversationThread` gave for the analysis and `u1`
- **WHEN** `resolveConversationThread` runs again for the analysis and `u1`
- **THEN** the store gives the same thread id

#### Scenario: The newest conversation of the person wins

- **GIVEN** two live conversations of `u1` in the analysis, and the second has the newer update time
- **WHEN** `resolveConversationThread` runs for the analysis and `u1`
- **THEN** the store gives the second thread

#### Scenario: The threads of other persons and other types do not match

- **GIVEN** a conversation of `u2`, a report thread of `u1`, and an archived conversation of `u1` in the analysis
- **WHEN** `resolveConversationThread` runs for the analysis and `u1`
- **THEN** the store makes and gives a new thread

#### Scenario: Concurrent calls make one thread

- **GIVEN** an analysis with no thread of `u1`
- **WHEN** two calls of `resolveConversationThread` for the analysis and `u1` run at the same time
- **THEN** both give the same thread id, and the analysis has one conversation of `u1`

## MODIFIED Requirements

### Requirement: The thread store exposes thread operations via a DI factory

A `ThreadStore` SHALL be created via a dependency-injected factory bound to a Postgres pool (`createThreadStore(pool)`), exposing `createThread`, `getThread`, `updateTitle`, `setAutoTitle`, `setModel`, `archiveThread`, `unarchiveThread`, `purgeThread`, `listThreads`, `listRecentThreads`, and `resolveConversationThread`. Every returned `Thread` SHALL carry `deletedAt` — the archive tombstone, `null` on a live thread — so a caller can tell the two apart without inferring it from which query returned the row. `createThread` SHALL accept an optional `type`, an optional `parentThreadId`, and an optional `parentSeq` alongside the existing inputs. `getThread` SHALL return the row by `thread_id` and treat an archived row (`deleted_at` not null) as absent. `updateTitle` is the rename by a person: it SHALL change only the `title`, set `title_set_by_user` to `true` in the same statement, and bump `updated_at`. `archiveThread` SHALL be a soft delete — it SHALL set `deleted_at` rather than removing the row, and SHALL leave the thread's `messages` rows intact; applied to an already-archived thread it SHALL be a no-op that preserves the original `deleted_at`. `unarchiveThread` SHALL clear `deleted_at` so the thread returns to `getThread` and `listThreads`, and SHALL be a no-op on a live or absent thread. `purgeThread` SHALL be a hard delete — it SHALL remove the thread's `messages` rows and its `cortex_analysis_threads` row in a single transaction, and SHALL succeed as a no-op when no such thread exists. How each of these three verbs acts on a thread's descendants is specified separately. `listThreads` SHALL return threads whose `analysis_id` matches the supplied scope, ordered by `updated_at` descending, with pagination (`page`, `perPage`) plus a total count and a `hasMore` flag; it SHALL return only live threads unless the caller asks for archived ones. `listThreads` SHALL accept an optional `type` filter and an optional `parentThreadId` filter, each an exact match that narrows the result; an omitted filter SHALL NOT narrow anything, so a caller that supplies neither receives every type. `listRecentThreads` lists the newest live threads over each analysis, as its own requirement specifies. `resolveConversationThread` gives the conversation of one person in one analysis, as its own requirement specifies. `updated_at` SHALL reflect thread activity: it is bumped by title updates and by turn appends (the thread-history `appendTurn` touches it in the turn's transaction — see `harness-thread-history`), so the listing order is most-recently-active first. The bump SHALL only move `updated_at` forward — never to a value earlier than the row already holds, so a slower writer cannot rewind a fresher one's timestamp — and SHALL NOT touch an archived row.

#### Scenario: Listing is scoped to one analysis

- **GIVEN** threads exist under analysis A and analysis B
- **WHEN** `listThreads` is called with analysis A's scope
- **THEN** only analysis A's live threads are returned, newest-updated first

#### Scenario: Listing paginates

- **GIVEN** more threads than one page holds
- **WHEN** `listThreads` is called with a `page` and `perPage`
- **THEN** it returns that page's threads plus the total count and a `hasMore` flag

#### Scenario: Update changes only the title

- **GIVEN** a live thread
- **WHEN** `updateTitle` is called
- **THEN** only the `title`, `title_set_by_user`, and `updated_at` change, `title_set_by_user` is `true`, and no other field is persisted

#### Scenario: Archive hides the thread and keeps everything

- **GIVEN** a live thread with persisted messages
- **WHEN** `archiveThread` is called
- **THEN** the thread no longer appears in the default `listThreads` or in `getThread`, and its row and every one of its `messages` rows remain in storage

#### Scenario: Archiving twice preserves the original tombstone

- **GIVEN** a thread archived at time T
- **WHEN** `archiveThread` is called again
- **THEN** the call succeeds and the row's `deleted_at` still reads T

#### Scenario: Unarchive returns the thread to view

- **GIVEN** an archived thread with persisted messages
- **WHEN** `unarchiveThread` is called
- **THEN** the thread is returned by `getThread`, appears in `listThreads` for its analysis, and its messages are readable as before

#### Scenario: A live thread reports no tombstone

- **GIVEN** a live thread
- **WHEN** it is returned by `getThread` or `listThreads`
- **THEN** its `deletedAt` is null

#### Scenario: Delete removes the thread and its messages

- **GIVEN** a live thread with persisted messages
- **WHEN** `purgeThread` is called
- **THEN** the `cortex_analysis_threads` row is gone, no `messages` row remains for that `thread_id`, and `getThread` returns null

#### Scenario: Delete leaves no partial state when it fails

- **GIVEN** a thread whose delete fails partway
- **WHEN** the failure is observed
- **THEN** neither the thread row nor any of its messages have been removed

#### Scenario: Deleting an absent thread succeeds

- **GIVEN** a `thread_id` with no row and no messages
- **WHEN** `purgeThread` is called
- **THEN** the call succeeds and reports no error

#### Scenario: Activity reorders the listing

- **GIVEN** two live threads where the older-updated one receives a new appended turn
- **WHEN** `listThreads` runs for their analysis
- **THEN** the thread with the newer turn lists first

#### Scenario: An unfiltered listing returns every type

- **GIVEN** an analysis holding a conversation thread and two report threads, all live
- **WHEN** `listThreads` runs with neither a `type` nor a `parentThreadId` filter
- **THEN** all three threads are returned

#### Scenario: The type filter narrows to one kind of thread

- **GIVEN** an analysis holding a conversation thread and two report threads
- **WHEN** `listThreads` runs with the `conversation` type filter
- **THEN** only the conversation thread is returned, and the total count describes that narrowed set

#### Scenario: The parent filter lists one thread's children

- **GIVEN** a conversation thread with two child threads, and another conversation thread with one child, all under one analysis
- **WHEN** `listThreads` runs with the first conversation thread as the `parentThreadId` filter
- **THEN** only its two children are returned

#### Scenario: Both filters narrow together

- **GIVEN** a conversation thread with one report child and one conversation child
- **WHEN** `listThreads` runs with that thread as the `parentThreadId` filter and `report` as the `type` filter
- **THEN** only the report child is returned, and the total count describes that narrowed set
