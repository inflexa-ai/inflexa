## MODIFIED Requirements

### Requirement: A backfill records the message ids of older rows

The harness MUST export `backfillMessageIds(pool, options?)`. It records the message ids of the rows that a version before the table stored. A host decides when it runs. The cli runs it in its pre-launch hook, and Cortex runs it as an operator job.

The backfill MUST read `messages` in the order of `(thread_id, seq)`, with a keyset cursor, in batches of at most `batchSize` rows. The default `batchSize` is 1,000. Each batch is one transaction. It records the ids of the display envelopes of the batch, with no change of an existing record. It stores the key of the last row of the batch as the cursor.

Thus a stop between two batches loses no committed batch, and a later call continues after the stored cursor. When a batch reads fewer rows than `batchSize`, the batch also stores the completion time. A call after the completion reads the stored state and records nothing.

Each batch MUST lock the stored state of the backfill. Thus two concurrent calls never read the same batch. The backfill MUST only read `messages`, and it MUST NOT lock a row of `messages`.

Until the backfill is complete, each delete of `messages` rows MUST first wait for a batch that runs. This includes the tail retraction and `purgeAnalysis`. A batch MUST NOT start while such a delete runs. Thus a batch never records a row that a delete removed. After the completion, a delete waits for no batch.

The success value MUST give the count of the `messages` rows that the call read, and the count of the ids that it recorded. A failed query MUST ride the error channel as a `DbError`. The stored cursor then stays at the last committed batch.

A row that a writer of an earlier version stores behind the cursor gets no record. Thus a host MUST run the backfill only after each writer of its database records the ids. The table `cortex_message_id_backfill` holds the stored state: the cursor and the completion time. The migration makes its one row, with no cursor and no completion time.

#### Scenario: A backfill records each older id

- **GIVEN** older rows of two threads, with display envelopes and no records, and a `batchSize` smaller than the count of the rows
- **WHEN** `backfillMessageIds` runs
- **THEN** each display message id of the two threads has a record with the `seq` of its first row
- **AND** the stored state holds the completion time

#### Scenario: A backfill continues after its cursor

- **GIVEN** older rows of two threads with no records, and a stored cursor at the last row of the first thread
- **WHEN** `backfillMessageIds` runs
- **THEN** it records the ids of the second thread, and it reads no row of the first thread

#### Scenario: A complete backfill records nothing

- **GIVEN** a backfill that stored its completion time
- **WHEN** `backfillMessageIds` runs again
- **THEN** it reads no row of `messages`, and it records no id

#### Scenario: A record of a later round stays

- **GIVEN** a turn whose older first round holds a message id with no record, and whose later round recorded the same id
- **WHEN** `backfillMessageIds` runs
- **THEN** the record keeps the `seq` of the later round, and `loadMessage` gives the same message as the transcript read

#### Scenario: A delete waits for a batch that runs

- **GIVEN** a batch of the backfill that read a row of the tail turn of a thread, and did not commit
- **WHEN** `retractLastTurn` runs on that thread, and the batch then commits a record of that row
- **THEN** the retract completes after the batch, and no record of the retracted turn remains

#### Scenario: An empty database completes at once

- **GIVEN** a database with no `messages` row
- **WHEN** `backfillMessageIds` runs
- **THEN** it stores the completion time, and it reports no row read and no id recorded
