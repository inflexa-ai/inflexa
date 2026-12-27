# Proposal

## Why

A person who looks at the steps of a run, or at a list of analyses, sees names and states. To learn what a step found, or what an analysis is about, the person must open each one.

## What Changes

- The summary of a step can hold one short line with its result. The step agent writes it in the call that gives the summary, thus no new model call runs.
- The synthesis of a run can hold one short line about the analysis. The run row keeps it.
- One read gives the line of each analysis of a list: the line of its newest run that has one.
- With nothing good to say, there is no line.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `step-interpretation-summary`: the result line of a step.
- `run-synthesizer`: the line about the analysis.
- `analysis-summary-reads`: the read of the lines of a list.

## Impact

- `src/tools/sandbox/submit-step-summary.ts`, `src/execution/`, `src/schemas/`, `src/contracts/` (the step summary and the run synthesis), `src/prompts/`, `src/state/` (one new column of `cortex_runs`, and one read).
- The contract is additive. A host passes the lines on, and an app shows nothing in the place of an absent line.
