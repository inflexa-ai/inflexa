## ADDED Requirements

### Requirement: The thread store reads, makes, and names the threads of an analysis

A `ThreadStore` SHALL be created via a dependency-injected factory bound to a Postgres pool (`createThreadStore(pool)`), exposing `createThread`, `getThread`, `updateTitle`, `setAutoTitle`, `setModel`, `listThreads`, `listRecentThreads`, and `resolveConversationThread`. Every returned `Thread` SHALL carry `deletedAt` — the archive tombstone, `null` on a live thread — so a caller of `createThread` can tell that the row that it got back is archived. A row can be archived from an earlier version, and its messages stay in storage. `createThread` SHALL accept an optional `type`, an optional `parentThreadId`, and an optional `parentSeq` alongside the existing inputs. `getThread` SHALL return the row by `thread_id` and treat an archived row (`deleted_at` not null) as absent. `updateTitle` is the rename by a person: it SHALL change only the `title`, set `title_set_by_user` to `true` in the same statement, and bump `updated_at`. The store SHALL offer no operation that archives, restores, or deletes one thread, because a conversation is a part of its analysis and only the purge of the analysis removes it. `listThreads` SHALL return threads whose `analysis_id` matches the supplied scope, ordered by `updated_at` descending, with pagination (`page`, `perPage`) plus a total count and a `hasMore` flag; it SHALL return only live threads, and the total count SHALL count only them. `listThreads` SHALL accept an optional `type` filter and an optional `parentThreadId` filter, each an exact match that narrows the result; an omitted filter SHALL NOT narrow anything, so a caller that supplies neither receives every type. `listRecentThreads` lists the newest live threads over each analysis, as its own requirement specifies. `resolveConversationThread` gives the conversation of one person in one analysis, as its own requirement specifies. `updated_at` SHALL reflect thread activity: it is bumped by title updates and by turn appends (the thread-history `appendTurn` touches it in the turn's transaction — see `harness-thread-history`), so the listing order is most-recently-active first. The bump SHALL only move `updated_at` forward — never to a value earlier than the row already holds, so a slower writer cannot rewind a fresher one's timestamp — and SHALL NOT touch an archived row.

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

#### Scenario: A live thread reports no tombstone

- **GIVEN** a live thread
- **WHEN** it is returned by `getThread` or `listThreads`
- **THEN** its `deletedAt` is null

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

#### Scenario: A stored archived thread stays out of view

- **GIVEN** an analysis with a live thread and a thread whose `deleted_at` is set
- **WHEN** `listThreads` runs for the analysis, and `getThread` runs with the id of the archived thread
- **THEN** the listing gives the live thread only with a total of 1, and `getThread` gives null

## MODIFIED Requirements

### Requirement: Authorization is owned by the host

The thread store SHALL operate by `thread_id` alone for the thread detail and the title update; it SHALL NOT compare a thread's `analysis_id` against a request scope. Any caller-authorization policy SHALL be owned by the host and applied before it invokes the store.

#### Scenario: getThread is keyed by thread id alone

- **GIVEN** a thread owned by analysis B
- **WHEN** `getThread` is called with that `thread_id`
- **THEN** the live row is returned without the store comparing it against any request scope

#### Scenario: Host denies before invoking the store

- **GIVEN** the host determines a caller lacks access to an analysis
- **WHEN** the request is handled
- **THEN** the host does not call the thread store

## REMOVED Requirements

### Requirement: The thread store exposes thread operations via a DI factory

**Reason**: The operations that archive, restore, and purge one thread go.

**Migration**: The added requirement keeps each other operation.

### Requirement: Hard delete reclaims only what the host has stopped writing

**Reason**: No product archives, restores, or deletes one conversation. A conversation is a part of its analysis.

**Migration**: None. The purge of an analysis removes its threads (analysis-purge).

### Requirement: Archive acts on the whole subtree and unarchive acts on one thread

**Reason**: No product archives, restores, or deletes one conversation. A conversation is a part of its analysis.

**Migration**: None. The purge of an analysis removes its threads (analysis-purge).

### Requirement: Hard delete reclaims the whole subtree

**Reason**: No product archives, restores, or deletes one conversation. A conversation is a part of its analysis.

**Migration**: None. The purge of an analysis removes its threads (analysis-purge).

### Requirement: Hard delete gives the ledger rows of the subtree to the analysis

**Reason**: No product archives, restores, or deletes one conversation. A conversation is a part of its analysis.

**Migration**: None. The purge of an analysis removes its threads (analysis-purge).

### Requirement: An archived thread is discoverable so it can be restored

**Reason**: No product archives, restores, or deletes one conversation. A conversation is a part of its analysis.

**Migration**: None. A listing gives live threads only.
