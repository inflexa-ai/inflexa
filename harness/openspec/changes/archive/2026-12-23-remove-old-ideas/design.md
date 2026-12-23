# Design

## Context

- `thread-store.ts` holds three verbs with a subtree walk, 14 deletes in one transaction, and a long explanation. Only tests call them.
- A host had a delete route in the past. Thus a row with `deleted_at` can exist, and the threads and the messages of it are still stored.
- The reference store and its lookup tool are gone. Reference data is a file of the project, or a step agent downloads it before its script runs.
- The change of the data profile (one profile for each index root) removes the staged inputs of an analysis. The parts of this change that touch the same text come after it.

## Goals / Non-Goals

**Goals:** no code for a verb that the product does not have, and no text that sends an agent to a thing that does not exist.

**Non-Goals:** the purge of an analysis, the provenance classification of a read (`source: "input"`), the artifact role `input` of the local API, and the tool `scan_inputs`. There, "input" is what a computation reads, or it belongs to a contract with a client.

## Decisions

1. **The column `deleted_at` and its readers stay.** A removal of the column would show again each conversation that a person deleted in the past. A migration that purges those rows would delete data that nobody asked to delete. The cost is one predicate in each read.
2. **`Thread.deletedAt` stays, and `includeArchived` goes.** `createThread` gives an existing row back, also an archived one, and the open of a chat turn refuses it through `deletedAt`. No caller widens a listing.
3. **The index `cortex_tool_outputs_thread_idx` goes with a migration.** Each kept output pays for it, and no statement reads it now. The column `thread_id` stays: the loop reads it back with the text.
4. **A test archives a thread with one UPDATE in a fixture.** It writes the state that a stored row can have, and the store keeps no verb for a test.
5. **A skill says what the data is, and what to do when it is absent.** The curated datasets are in the description of the download tool, thus a skill does not say which dataset is available. A skill keeps each fact about the content: the columns, the build, the contig names, the organism, and the format of the publisher.
6. **`project-file` and not `file`.** An output is a file too. `dimension` needs no prefix, because only a profile writes one.
7. **`data/inputs` stays read-only for a chat.** No host stages inputs there now, but the disk of an analysis from an earlier version can hold them. The CLI moves such a tree away in the background, and the move can fail and wait for a later start. A write into the tree would change the input of a run that is over, or go away with the move. This is the same rule as for `deleted_at`: stored data of an earlier version keeps its protection.

## Risks / Trade-offs

- [A host adopts the harness and its tests call `archiveThread`] → the type check fails at once, and the fixture is one statement.
- [A skill that no longer promises a dataset can make an agent stop early] → each skill tells the agent to get the data first when it can, and to report only then.

## Migration Plan

One migration drops the index with `DROP INDEX IF EXISTS`. The release has a downtime, thus no earlier version runs beside it.
