# Design

## Context

`readTurnContext` reads `cortex_analysis_state.context`, and `contextRecordsFor` makes the `analysis-context` record from it. `upsertAnalysis` writes the column on each call, thus a call with no text would clear the text of a person.

## Goals / Non-Goals

**Goals:** the model gets no new record of the goal, and the stored texts stay.

**Non-Goals:** the drop of the column, and a change of the rows that stored threads hold.

## Decisions

- **`upsertAnalysis` names no `context` column.** Its update then leaves the text as it is. To write `NULL` would delete the text.
- **`analysis-context` stays in `CONTEXT_KINDS`.** `contextRecordOf` parses the kind of a stored record with that list. Without the kind, the stored record is no context record for its readers.
- **A stored record stays in the history of its thread** until a compaction removes it. The stored rows of a thread do not change, thus the prompt cache keeps its prefix.
- **`loadAnalysisStatus` stays**, because a host reads the status with it. The chat turn no longer calls it.

## Risks / Trade-offs

- An older replica still writes the column during a rolling deploy. The column exists, thus the write works. That replica can still replace a stored text, thus a host stops each older replica first.
