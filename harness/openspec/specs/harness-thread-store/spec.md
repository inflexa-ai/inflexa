# harness-thread-store Specification

## Purpose

The harness owns conversation-thread metadata in the `cortex_analysis_threads` table, exposed through the `ThreadStore` module (`thread-store.ts`). One row per conversation thread — keyed by the UI-generated `thread_id` (a random UUID; one analysis has many threads) — carries the analysis scope, title, timestamps, and a soft-delete tombstone that the harness `messages` table deliberately lacks. A row also records what kind of session it is, which thread spawned it, and the point in that parent's transcript where the spawn happened, so a report session can stand as a child of the analysis conversation that asked for it.

This store exists because the harness keeps two message stores, selected by execution context, with no indirection between them. A conversation thread spans many HTTP requests, so turn N+1 must load turns 1..N — it needs a durable, queryable store (this table plus the `messages` table behind `ThreadHistory`; see the harness-thread-history spec). A workflow / sandbox agent loop, by contrast, runs inside one DBOS workflow body where the step cache is already the self-contained, replay-correct source of truth — writing those messages to a thread table would create a second source of truth that diverges on replay. So thread metadata and conversation messages are conversation-scoped only; their vocabulary is shaped so that reaching for them inside a workflow step is obviously wrong.

Authorization is not this store's job. The store's detail, title-update, and delete operations are keyed by `thread_id` alone and perform no analysis-ownership check — the host applies whatever access policy it runs at its edge before it invokes the store. `listThreads` is scoped to a single `analysis_id` as a query filter (an analysis's thread list), not as an auth gate.

## Requirements

### Requirement: Thread metadata is stored in a harness-native table

Conversation thread metadata SHALL be persisted in the harness-owned `cortex_analysis_threads` table. Each row SHALL carry `thread_id` (primary key, the UI-generated thread UUID), `analysis_id`, `title`, `created_at`, `updated_at`, a nullable `deleted_at` (soft-delete tombstone; `NULL` means live), `thread_type` (not null, defaulting to `conversation`), a nullable `parent_thread_id` referencing `cortex_analysis_threads(thread_id)` with `ON DELETE CASCADE`, and a nullable `parent_seq` holding the parent thread's `messages.seq` at the moment the child was spawned. Each row SHALL also carry `title_set_by_user` (not null, defaulting to `false`), which records whether a person set the title. Each row MUST also carry a nullable `model`. The column holds the id of the model that the thread runs on, and null means the model of the host. A versioned migration MUST add the column, and an existing row gets null. The table SHALL be indexed by `analysis_id` (live rows only) to support listing, and by `parent_thread_id` over every row, live and archived alike, to support child listing and the subtree walk. An index on `updated_at` descending and `thread_id`, over the live rows only, MUST serve the listing of the newest threads over each analysis. A versioned migration MUST add that index. The `parent_thread_id` index SHALL carry no `deleted_at` predicate: the subtree walk must reach archived descendants and the referential trigger behind `ON DELETE CASCADE` is the database's own query, so neither can supply one, and Postgres uses a partial index only where it can prove the predicate holds. The three columns beyond the tombstone SHALL be introduced additively, so an existing row acquires `thread_type = 'conversation'` with a null parent and a null anchor and no backfill runs. The `title_set_by_user` column SHALL arrive through a versioned migration. The table SHALL NOT carry a free-form `metadata` column — working memory lives in `cortex_working_memory`, and nothing else reads thread metadata.

#### Scenario: A thread row round-trips

- **GIVEN** a thread created with a `thread_id` and `analysis_id`
- **WHEN** the thread is read back by `thread_id`
- **THEN** its `analysis_id`, `title`, and timestamps are returned unchanged, with `deleted_at` null

#### Scenario: createThread is idempotent on thread_id

- **GIVEN** a thread already created with a `thread_id`
- **WHEN** a second create is attempted for that `thread_id`
- **THEN** no duplicate row is created and the existing row's `created_at` is preserved

#### Scenario: A thread created without a type or a parent is a conversation

- **GIVEN** a create that names neither a type nor a parent
- **WHEN** the row is read back
- **THEN** its `thread_type` reads `conversation`, and its `parent_thread_id` and `parent_seq` are both null

#### Scenario: A child thread round-trips its type, parent, and anchor

- **GIVEN** a thread created with a type, a parent thread id, and a parent sequence number
- **WHEN** the thread is read back by `thread_id`
- **THEN** all three values are returned unchanged

#### Scenario: The update-time index exists

- **WHEN** the migrations ran
- **THEN** an index on `cortex_analysis_threads(updated_at DESC, thread_id)` for the live rows exists

#### Scenario: A new thread runs on the model of the host

- **WHEN** a thread is created
- **THEN** its `model` reads null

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

### Requirement: Hard delete reclaims only what the host has stopped writing

`purgeThread` SHALL guarantee that it creates no orphaned `messages` rows of its own — for the named thread or for any of its descendants — and SHALL NOT be specified as serialized against concurrent writers. The database cascade on `parent_thread_id` removes a descendant's metadata row but cannot reach that descendant's `messages`, because `messages` carries no foreign key to `cortex_analysis_threads`; the explicit subtree delete is therefore what prevents the orphan, and the cascade stands behind it as a backstop. A turn append that commits after the delete transaction persists messages under a `thread_id` with no metadata row, because `appendTurn` deliberately tolerates a missing metadata row (see `harness-thread-history`). Such rows are not attributable to any analysis and are therefore unreachable by any later thread-scoped or analysis-scoped reclamation. A host SHALL therefore stop writes to every thread in the subtree — unbinding each from any live conversation — before invoking `purgeThread`; the store SHALL NOT attempt to enforce that, since it cannot observe the host's in-flight turns.

#### Scenario: Delete creates no orphan of its own

- **GIVEN** a live thread with persisted messages and no concurrent writer
- **WHEN** `purgeThread` completes
- **THEN** no `messages` row for that `thread_id` remains

#### Scenario: A descendant's messages go with the descendant

- **GIVEN** a parent thread with a child thread, each carrying messages, and no concurrent writer
- **WHEN** `purgeThread` runs on the parent
- **THEN** no `messages` row remains for the parent or for the child

#### Scenario: A turn committing after a delete is not recovered

- **GIVEN** a thread deleted while a turn append was in flight
- **WHEN** the append commits afterwards
- **THEN** its messages persist with no metadata row, and the store reports no error and makes no claim to have removed them

### Requirement: A child thread names an existing parent in the same analysis and pins an anchor

`createThread` SHALL reject a create whose named parent carries a different `analysis_id` than the child, a create that supplies a `parentThreadId` without a `parentSeq`, and a create that supplies a `parentSeq` without a `parentThreadId`. Every one of these rules SHALL be conditional on the caller supplying a parent or an anchor: a create that names neither is untouched by them, so first-turn conversation creation keeps working exactly as it does today. These are data-integrity rules, not authorization: they keep a parent edge inside one analysis and keep the checkpoint anchor paired with the edge it belongs to, and they SHALL NOT be read as the store comparing a caller's request scope against a row.

A parent that names no row SHALL be left to the foreign key. The constraint rejects the insert itself, and `tryMutation` already classifies a constraint rejection as the `constraint_violation` variant of `DbError`, so the store SHALL NOT issue a separate existence query for it.

`createThread` SHALL widen its error channel to carry the rules it does enforce itself. The added variants SHALL follow the repository's domain-error vocabulary — a string `type` plus the identifiers a caller needs — and SHALL distinguish an analysis mismatch from an unpaired anchor.

The pairing rule exists because a child thread's `parent_seq` is the frozen point in the parent's transcript that the child was spawned from. A parent edge with no anchor would leave a consumer no way to tell which prefix of the parent the child was built on.

The idempotency rule already specified for `createThread` takes precedence over all of this, and the store SHALL NOT be specified to override it. A create for a `thread_id` that already exists inserts nothing, so no constraint is evaluated and no supplied parent is read; the call returns the existing row unchanged. A caller that needs its supplied type, parent, or anchor to have been persisted SHALL compare them against the returned row.

#### Scenario: A create with no parent and no anchor is unaffected

- **WHEN** `createThread` is called with neither a `parentThreadId` nor a `parentSeq`
- **THEN** the row is written with a null parent and a null anchor, and no parent rule is evaluated

#### Scenario: A parent that does not exist is rejected by the constraint

- **WHEN** `createThread` is called with a new `thread_id` and a `parentThreadId` that names no row
- **THEN** the insert fails on the foreign key, the call returns a `constraint_violation`, and no row is written

#### Scenario: A repeat create returns the existing row without evaluating its parent

- **GIVEN** a thread that already exists
- **WHEN** `createThread` is called for that `thread_id` with a `parentThreadId` that names no row
- **THEN** the call succeeds, returns the existing row unchanged, and writes nothing

#### Scenario: A parent in another analysis is rejected

- **GIVEN** a thread owned by analysis B
- **WHEN** `createThread` is called under analysis A naming that thread as the parent
- **THEN** the create fails and no row is written

#### Scenario: A parent without an anchor is rejected

- **WHEN** `createThread` is called with a `parentThreadId` and no `parentSeq`
- **THEN** the create fails and no row is written

#### Scenario: An anchor without a parent is rejected

- **WHEN** `createThread` is called with a `parentSeq` and no `parentThreadId`
- **THEN** the create fails and no row is written

#### Scenario: An archived parent still satisfies the integrity check

- **GIVEN** an archived thread under analysis A
- **WHEN** `createThread` is called under analysis A naming that thread as the parent, with an anchor
- **THEN** the create succeeds, because the parent row exists and belongs to the analysis

### Requirement: The thread type is a closed set the store validates

`thread_type` SHALL hold one value from a closed set the harness defines: `conversation`, `report`, `planner`, and `analogy`. `conversation` is the default and describes the analysis conversation the product has always had. `report` describes a report session spawned from one. `planner` and `analogy` describe an agent instance of a thread (see the agent-instances capability).

The set SHALL be expressed as a type in the store's public surface, so `Thread.threadType` and `CreateThreadInput.type` both carry it and a caller cannot name a value outside it at compile time. `createThread` SHALL also reject an out-of-set value at run time, because a value read from a database row or crossing a package boundary is not covered by the compile-time type.

The set is closed rather than free-form because the thread's type selects the agent that runs it. That resolution is a separate capability, and it can only be exhaustive over a set with a known membership — a free-form column would push an unmatched value into a run-time fallback that no reader could enumerate.

#### Scenario: A thread created with no type defaults to conversation

- **WHEN** `createThread` is called with no `type`
- **THEN** the row's `thread_type` reads `conversation`

#### Scenario: Each member of the set round-trips

- **WHEN** a thread is created with each member of the set
- **THEN** each row reads back the type it was created with

#### Scenario: A type outside the set is rejected

- **WHEN** `createThread` is called with a `type` that is in no member of the set
- **THEN** the create fails and no row is written

### Requirement: Archive acts on the whole subtree and unarchive acts on one thread

`archiveThread` SHALL stamp `deleted_at` on the named thread and on every descendant reachable through `parent_thread_id`, at any depth, so a hidden thread never leaves a visible child behind. It SHALL preserve the existing tombstone of any thread in the subtree that was already archived. `unarchiveThread` SHALL clear `deleted_at` on the named thread alone and SHALL leave every descendant as it found it. Neither verb SHALL touch `updated_at` on any row it reaches, for the reason `unarchiveThread` already carries: that column orders the listing by conversation activity, and moving a thread out of view or back into it is not activity.

The asymmetry is deliberate. A symmetric cascade would restore a child that a user had archived on its own before the parent was archived, so the schema would have to record whether a cascade or a deliberate action set each tombstone. With the asymmetry no row carries that distinction, and every archived thread is recovered the same way — by naming it, which a listing widened with `includeArchived` supplies.

#### Scenario: Archiving a parent hides its children

- **GIVEN** a live conversation thread with two live report threads as children
- **WHEN** `archiveThread` runs on the conversation thread
- **THEN** none of the three appear in `getThread` or in a default `listThreads`, and every row and message remains in storage

#### Scenario: Archiving reaches a grandchild

- **GIVEN** a live thread with a child, and that child with a child of its own
- **WHEN** `archiveThread` runs on the top thread
- **THEN** all three carry a `deleted_at` stamp

#### Scenario: A child archived earlier keeps its own tombstone

- **GIVEN** a child archived at time T, whose parent is archived later at time U
- **WHEN** the child's row is read
- **THEN** its `deleted_at` still reads T

#### Scenario: A cascade archive leaves the activity clock alone

- **GIVEN** a live conversation thread with a live child, each carrying an `updated_at` stamp
- **WHEN** `archiveThread` runs on the conversation thread and `unarchiveThread` runs on it afterwards
- **THEN** both rows carry the `updated_at` value they held before the archive

#### Scenario: Unarchiving a parent leaves its children archived

- **GIVEN** a conversation thread and its two child threads, all archived by one archive of the parent
- **WHEN** `unarchiveThread` runs on the conversation thread
- **THEN** the conversation thread returns to `getThread` and to a default `listThreads`, and both children stay archived

#### Scenario: An archived child is recovered by naming it

- **GIVEN** an archived child thread whose parent is live
- **WHEN** `unarchiveThread` runs on the child
- **THEN** the child returns to `getThread` and appears in a default `listThreads` for its analysis

### Requirement: Hard delete reclaims the whole subtree

`purgeThread` MUST remove the named thread and each descendant that `parent_thread_id` reaches, at any depth. It MUST also remove the `messages` rows, the recorded message ids, the turn records, and the kept tool outputs of each thread in that set. It does this in the one transaction that it opens.

Each of these deletes MUST cover the depth that the database cascade covers. The cascade removes the descendant thread rows recursively. The messages, the recorded message ids, the turn records, and the kept tool outputs have no foreign key to a thread row. Thus a shallower delete leaves the rows of a deeper thread with nothing that names them.

The purge reaches a kept tool output by its `thread_id` (refer to the postgres-storage-backend capability). The delete MUST use the subtree walk of the other deletes, before the delete of the thread rows. A kept text of a run names no thread, thus a thread purge does not reach it.

A failure partway MUST leave the whole subtree intact. No thread loses its transcript, and no transcript loses the thread that names it.

`purgeThread` MUST give back the ids of the threads that it erased, as a readonly array in no promised order. The transaction walks that set already, thus the value restates nothing that the store must compute again. The array MUST carry the named thread and each descendant. A purge that removes nothing MUST give back an empty array, thus an absent thread stays a success with no member.

The store MUST give the ids alone. It holds a Postgres pool and no filesystem seam, thus it names no file and it removes none. A host that reclaims the bytes of a purged thread makes each path from these ids, with the layout helper of the workspace.

#### Scenario: Purging a parent removes its children

- **GIVEN** a conversation thread with two child threads, each with messages
- **WHEN** `purgeThread` runs on the conversation thread
- **THEN** no `cortex_analysis_threads` row and no `messages` row remains for any of the three

#### Scenario: Purging reaches a grandchild's messages

- **GIVEN** a thread with a child, and that child with a child of its own, each with messages
- **WHEN** `purgeThread` runs on the top thread
- **THEN** no `messages` row remains for any of the three threads

#### Scenario: Purging removes the recorded message ids of the subtree

- **GIVEN** a conversation thread with a child thread, and each thread with a written chat turn
- **WHEN** `purgeThread` runs on the conversation thread
- **THEN** no `cortex_message_ids` row remains for either thread

#### Scenario: Purging removes the turn records

- **GIVEN** a conversation thread with a child thread, and each thread with a closed chat turn
- **WHEN** `purgeThread` runs on the conversation thread
- **THEN** no `cortex_thread_turns` row remains for either thread

#### Scenario: Purging removes the kept tool outputs of the subtree

- **GIVEN** a conversation thread with a child thread, and each thread with a kept text of a chat turn
- **AND** a kept text of a run of the same analysis
- **WHEN** `purgeThread` runs on the conversation thread
- **THEN** no `cortex_tool_outputs` row remains for either thread, and the kept text of the run stays

#### Scenario: Purging a child leaves its parent standing

- **GIVEN** a conversation thread with two child threads
- **WHEN** `purgeThread` runs on one child
- **THEN** that child and its messages are gone, and the conversation thread and the other child do not change

#### Scenario: A failed subtree delete leaves everything

- **GIVEN** a subtree whose delete fails partway
- **WHEN** the failure occurs
- **THEN** each thread row, each message, each recorded message id, each turn record, and each kept tool output of the subtree remains

#### Scenario: The purge names every thread that it erased

- **GIVEN** a conversation thread with two child threads
- **WHEN** `purgeThread` runs on the conversation thread
- **THEN** it gives back the three thread ids

#### Scenario: A purge of an absent thread names nothing

- **GIVEN** a thread id with no row
- **WHEN** `purgeThread` runs on it
- **THEN** the call succeeds, and it gives back an empty array

### Requirement: Authorization is owned by the host

The thread store SHALL operate by `thread_id` alone for thread detail, title update, and delete; it SHALL NOT compare a thread's `analysis_id` against a request scope. Any caller-authorization policy SHALL be owned by the host and applied before it invokes the store.

#### Scenario: getThread is keyed by thread id alone

- **GIVEN** a thread owned by analysis B
- **WHEN** `getThread` is called with that `thread_id`
- **THEN** the live row is returned without the store comparing it against any request scope

#### Scenario: Host denies before invoking the store

- **GIVEN** the host determines a caller lacks access to an analysis
- **WHEN** the request is handled
- **THEN** the host does not call the thread store

### Requirement: Workflow transcripts remain internal execution cache state

Workflow and sandbox agent loop transcripts SHALL remain internal DBOS execution/cache state and SHALL NOT be migrated by the conversation thread-history startup backfill. Deployments of this change SHALL drain or cancel active DBOS workflows before enabling the AI SDK loop/runtime.

#### Scenario: Completed workflow cache is not migrated

- **WHEN** startup runs the thread-history AI SDK backfill
- **THEN** it migrates conversation `messages` rows only and does not rewrite DBOS operation outputs

#### Scenario: Active workflows are not replayed across the migration

- **WHEN** this change is deployed
- **THEN** operators drain or cancel active DBOS workflows before starting the AI SDK runtime

### Requirement: Analysis outputs remain Cortex-native results

Completed analysis outputs SHALL remain represented by Cortex-native ledgers, typed run streams, artifact records, files, vector entries, and working memory rows. Step summaries, synthesis JSON, reports, and artifact metadata SHALL NOT be converted to AI SDK model-message storage.

#### Scenario: Existing synthesis remains readable

- **GIVEN** a completed analysis run with `runs/{runId}/synthesis.json`
- **WHEN** the AI SDK message migration has run
- **THEN** the synthesis remains readable through the existing run/artifact output paths without a model-message migration

#### Scenario: Step summary remains a file-backed output

- **GIVEN** a completed step with its `summary.md`
- **WHEN** the AI SDK message migration has run
- **THEN** the step summary remains available as a Cortex-native file/artifact result

### Requirement: An archived thread is discoverable so it can be restored

`listThreads` SHALL accept an `includeArchived` flag that widens the listing to archived threads alongside live ones, so a host can offer a restore surface without holding thread ids it obtained elsewhere. The flag SHALL default to omitted-or-`false`, which returns live threads only — the behaviour every existing caller already depends on. When it is set, archived and live threads SHALL be returned together in the same `updated_at` descending order, and the total count and `hasMore` flag SHALL describe the same widened set the page was drawn from, so a caller can page through everything the listing reports. An archived thread in the result SHALL carry its `deletedAt` timestamp, which is the only thing distinguishing it from a live one. The store SHALL NOT offer a way to list archived threads to the exclusion of live ones; a caller wanting that filters on `deletedAt`, which the returned shape makes possible.

#### Scenario: The default listing still excludes archived threads

- **GIVEN** an analysis with one live and one archived thread
- **WHEN** `listThreads` is called without `includeArchived`
- **THEN** only the live thread is returned, and the total counts one

#### Scenario: Asking for archived threads returns both

- **GIVEN** an analysis with one live and one archived thread
- **WHEN** `listThreads` is called with `includeArchived` set
- **THEN** both threads are returned, and the archived one carries a non-null `deletedAt`

#### Scenario: The widened listing counts what it can page to

- **GIVEN** an analysis with more live-plus-archived threads than one page holds
- **WHEN** `listThreads` is called with `includeArchived` and a `perPage` smaller than that set
- **THEN** the total counts every live and archived thread, and `hasMore` is true

#### Scenario: A restored thread rejoins the default listing

- **GIVEN** an archived thread found through the widened listing
- **WHEN** `unarchiveThread` is called with the id it reported
- **THEN** the thread appears in a subsequent default `listThreads` with a null `deletedAt`

### Requirement: The automatic title write

`setAutoTitle(threadId, title)` SHALL set the title only while the live row has `title_set_by_user = false`, and it SHALL NOT change the flag. It SHALL bump `updated_at` forward the same way as `updateTitle`, and give the updated row, or `null` when it wrote nothing.

Each automatic naming path of the harness SHALL use `setAutoTitle`, and each host rename route SHALL use `updateTitle`. The chat turn writes the first-prompt title of a conversation through `setAutoTitle`.

#### Scenario: An automatic title replaces an earlier automatic title

- **GIVEN** a live thread whose title no person set
- **WHEN** `setAutoTitle` is called two times with two titles
- **THEN** the thread holds the second title, and `title_set_by_user` stays `false`

#### Scenario: A rename by a person stops each automatic title

- **GIVEN** a live thread that a person renamed through `updateTitle`
- **WHEN** `setAutoTitle` is called
- **THEN** the call gives `null`, and the title does not change

#### Scenario: The seed of a conversation obeys the flag

- **GIVEN** an existing conversation whose title a person cleared
- **WHEN** the next chat turn prepares
- **THEN** the title stays empty

### Requirement: The store lists the newest threads over each analysis

The thread store MUST give `listRecentThreads`. It takes a limit, an optional thread type, an optional list of analysis ids, and an optional user id. It MUST give the live threads, newest-updated first. The `thread_id` breaks a tie in ascending order, the order of `listThreads`. The read MUST give at most `limit` threads. The limit MUST be clamped to the range 1 to 200, the bounds of a page of `listThreads`.

Each filter MUST narrow the result:

- A type MUST narrow the result to that type.
- A list of analysis ids MUST narrow the result to the threads of those analyses. An empty list MUST give an empty result and send no query.
- A user id MUST narrow the result to the threads whose `user_id` equals it.
- An omitted filter MUST narrow nothing. Thus, with no list of analysis ids, the read gives the threads of each analysis.

The read MUST run as one SQL statement, whatever the length of the list of analysis ids. With no user id, it MUST walk the live threads through the index on the update time. Thus it does not sort each thread of each analysis. With a user id, it MUST walk the live threads of that user through an index on the user and the update time. A versioned migration MUST add that index. Each returned `Thread` MUST carry the same fields as a thread of `listThreads`. A failed query MUST ride the error channel as a `DbError`.

#### Scenario: The newest threads over two analyses

- **GIVEN** analysis A with threads updated at 10:00 and 12:00, and analysis B with a thread updated at 11:00
- **WHEN** `listRecentThreads` runs with a limit of 2
- **THEN** it gives the thread of A updated at 12:00, then the thread of B

#### Scenario: An archived thread is absent

- **GIVEN** an archived thread with the newest update time
- **WHEN** `listRecentThreads` runs
- **THEN** the archived thread is not in the result

#### Scenario: The type narrows the result

- **GIVEN** a conversation thread and a newer report thread
- **WHEN** `listRecentThreads` runs with the `conversation` type
- **THEN** it gives the conversation thread only

#### Scenario: The recent sessions of one person in a list of analyses

- **GIVEN** analysis A with a thread of `u1` and a newer thread of `u2`, and analysis C with the newest thread of `u1`
- **WHEN** `listRecentThreads` runs with the analysis ids `[A]` and the user id `u1`
- **THEN** it gives the thread of `u1` in A only

#### Scenario: One statement serves the read

- **WHEN** `listRecentThreads` runs over threads of 20 analyses, with a list of the 20 analysis ids and a user id
- **THEN** it sends one query

#### Scenario: The user index exists

- **WHEN** the migrations ran
- **THEN** an index on `cortex_analysis_threads(user_id, updated_at DESC, thread_id)` for the live rows exists

### Requirement: The store sets the model of a thread

The thread store MUST give `setModel(threadId, model)`. The operation MUST write the model id, or null, to the `model` column of the live thread. It MUST NOT change `updated_at`, because a change of the model is no activity of the thread. It MUST NOT change an archived row. It MUST return the thread, or null when no live thread has the id. Each returned `Thread` MUST carry `model`.

#### Scenario: A set model reads back

- **GIVEN** a live thread
- **WHEN** a caller sets the model `claude-opus-5`
- **THEN** `getThread` returns the model `claude-opus-5`, and `updated_at` did not change

#### Scenario: A null model clears the pin

- **GIVEN** a thread with the model `claude-opus-5`
- **WHEN** a caller sets the model null
- **THEN** `getThread` returns a null model

#### Scenario: An archived thread keeps its model

- **GIVEN** an archived thread
- **WHEN** a caller sets its model
- **THEN** the operation returns null, and the row does not change

### Requirement: A thread names its owner

Each row of `cortex_analysis_threads` MUST carry a `NOT NULL` `user_id`, the opaque user id of the person who owns the thread. `CreateThreadInput` MUST take a required `userId`, and `Thread` MUST give `userId`, typed `string`. The insert that makes the row MUST write the value. A second make of an existing row MUST NOT change its `user_id`, and it gives the stored value. A child thread takes the owner of its parent.

A versioned migration MUST give an owner to each thread that has none, and then set `NOT NULL`. The owner of such a thread comes from the first source that names a person:

1. the author of its first user message
2. the owner of its parent thread, level by level
3. the person of its active turn
4. the person of the newest run of its analysis
5. the person of the data profile of its analysis

If no source names a person for a thread, the migration MUST stop with an error that names such threads, and it MUST NOT set `NOT NULL`.

#### Scenario: A thread keeps the user of its first make

- **WHEN** a thread is made with `userId` `u1`
- **THEN** a read of the thread gives `userId` `u1`

#### Scenario: A second make keeps the first person

- **GIVEN** a thread made with `userId` `u1`
- **WHEN** a second make names the same thread id with `userId` `u2`
- **THEN** the store gives the thread with `userId` `u1`, and the row does not change

#### Scenario: The migration of a thread with no owner

- **GIVEN** a thread with no `user_id` whose first user message names the author `u1`
- **WHEN** the migration runs
- **THEN** the thread has `user_id` `u1`, and an insert with no `user_id` fails

### Requirement: listThreads narrows to one person

`ListThreadsInput` MUST take an optional `userId`. A user id MUST narrow the listing to the threads whose `user_id` equals it. The count and the page MUST use the same narrowed set. An omitted user id MUST narrow nothing. A thread with a null `user_id` MUST NOT match a user id.

#### Scenario: The listing of one person

- **GIVEN** an analysis with two threads of `u1` and one thread of `u2`
- **WHEN** `listThreads` runs for the analysis with `userId` `u1`
- **THEN** the page holds the two threads of `u1`, and `total` is 2

### Requirement: listThreads gives the page state of each report

Each thread that `listThreads` gives MUST carry `reportPage`. It MUST be `null` for a thread whose type is not `report`. For a report thread it MUST be one of these states:

- `none`: the thread has no draft document and no recorded version.
- `draft`: the thread has a draft document and no recorded version. It carries `rendered`, which is true when a preview of the session wrote a page and stamped the render. It is the marker of the stamp, not a check of the disk. A change of the draft after a render MUST keep `rendered` true, because the page of the last preview stays.
- `recorded`: the thread has a recorded version. It carries the id of the version and the time of its newest record. A version that no record stamped gives the time of the version.

A recorded version MUST win over a draft. The order of the threads MUST stay the order of the listing. The read MUST send no statement more than a listing without the state.

#### Scenario: A report with no page

- **GIVEN** a report thread with no session state and no version
- **WHEN** `listThreads` runs for its analysis with the type `report`
- **THEN** the thread carries `reportPage` with the state `none`

#### Scenario: A report with a draft

- **GIVEN** a report thread whose session state holds a draft document that no preview rendered, and no version
- **WHEN** `listThreads` runs for its analysis
- **THEN** the thread carries `reportPage` with the state `draft` and `rendered` false

#### Scenario: A draft with a rendered page

- **GIVEN** a report thread whose session state holds a draft document that a preview rendered, and no version
- **WHEN** `listThreads` runs for its analysis
- **THEN** the thread carries `reportPage` with the state `draft` and `rendered` true

#### Scenario: A draft that changed after its render

- **GIVEN** a report thread whose draft document changed after a preview rendered it, and no version
- **WHEN** `listThreads` runs for its analysis
- **THEN** the thread carries `reportPage` with the state `draft` and `rendered` true

#### Scenario: A pinned report with no draft

- **GIVEN** a report thread whose session state holds a snapshot and no draft document
- **WHEN** `listThreads` runs for its analysis
- **THEN** the thread carries `reportPage` with the state `none`

#### Scenario: A recorded report

- **GIVEN** a report thread with a draft document and a recorded version `v-1`
- **WHEN** `listThreads` runs for its analysis
- **THEN** the thread carries `reportPage` with the state `recorded`, the version id `v-1`, and the time of `v-1`

#### Scenario: A record replaces the version

- **GIVEN** a report thread whose version `v-1` was recorded at `t1`
- **WHEN** a second record replaces the version at `t2`
- **THEN** the thread carries `reportPage` with the state `recorded`, the version id `v-1`, and the time `t2`

#### Scenario: A conversation has no page state

- **GIVEN** a conversation thread
- **WHEN** `listThreads` runs for its analysis
- **THEN** the thread carries `reportPage` `null`

#### Scenario: The state adds no statement

- **WHEN** `listThreads` runs for a page of 50 report threads
- **THEN** the read sends 2 statements, the same as a listing of 50 conversation threads

### Requirement: Hard delete gives the ledger rows of the subtree to the analysis

In its one transaction, `purgeThread` MUST give each ledger row whose owner is an erased thread to the owner `analysis`, with no owner id, and it MUST keep the row. The store removes no file, and the host decides about the bytes, thus a row stays while its file can stay. The purge MUST NOT change a run row, a row of the owner analysis, or a row of a thread outside the subtree.

#### Scenario: The purge clears the session of the rows

- **GIVEN** a conversation thread `c-1` with a report thread `r-1`, a scratch row of each, a `write_file` row `notes/summary.md` of the owner analysis, a run row, and a scratch row of a different thread `c-2`
- **WHEN** `purgeThread` runs on `c-1`
- **THEN** each scratch row of `c-1` and `r-1` stays with the owner `analysis` and no owner id
- **AND** the row of `notes/summary.md`, the run row, and the row of `c-2` do not change

#### Scenario: A failed purge keeps the session of the rows

- **GIVEN** a subtree whose delete fails partway
- **WHEN** the failure occurs
- **THEN** each ledger row of the subtree keeps its owner thread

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
