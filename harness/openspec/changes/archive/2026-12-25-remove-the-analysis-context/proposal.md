# Proposal

## Why

An analysis no longer has a goal field (https://github.com/inflexa-ai/inflexa/issues/1028). The agent works without it. Today each chat turn still reads the stored text and gives it to the model.

## What Changes

- A chat turn adds no `[Analysis Context]` record.
- **BREAKING** `upsertAnalysis` takes no `context`, and `loadAnalysisStatus` gives no `context`.
- The column `cortex_analysis_state.context` stays, with the texts that persons typed. Nothing reads it or writes it. A later release drops it.

The goal of the working memory, the goal of a brief, and the name of an analysis from the goal of its chat do not change.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `chat-turn`: the kinds of the context records that a turn adds.
- `cortex-state-layer`: the two functions of the analysis row, and the column that stays.

## Impact

- `harness/src/app/message-assembly.ts`, `harness/src/app/chat-turn.ts`, and `harness/src/state/analyses.ts`.
- Each caller in `cli` and `evals`.
- A host drops the third argument of `upsertAnalysis`, and it reads no `context` from `loadAnalysisStatus`.
