# Tasks

## 1. The chart guide
- [x] 1.1 The prompt holds the chart guide from the contract. Verify: a test of the system prompt of the report agent.
- [x] 1.2 The report evals before and after. Verify: `compare` of the two reports.
- [x] 1.3 Two sessions over the analyses of the experiment. Verify: the survival chart binds `risk`, and the forest plot binds `p`, in the recorded documents.

## 2. describe of a large tool
- [x] 2.1 The list of fields and the read of one field. Verify: tests through `run_script` with the tools of a report session.

## 3. The charts and the derived table
- [x] 3.1 The third category of the volcano. Verify: the volcano tests.
- [x] 3.2 The refusal of a bar with no number. Verify: tests of the quick path, the stacked forms, and a composition.
- [x] 3.3 A derived name with no extension. Verify: tests of the two `write_derived` tools.
- [x] 3.4 The numbers of a chart. Verify: the figure tests, and a picture at the print size.

## 4. The number of a claim
- [x] 4.1 A pair of eval cases that fails on the defect. Verify: a run before the fix.
- [x] 4.2 The description of the contract, and its text in the prompt. Verify: a run after the fix, and all report cases again.

## 5. The read of a draft
- [x] 5.1 `draftView` refuses when a finished draft cannot show. Verify: tests of the reads against Postgres.

## Workflow follow-up
- At the sync, rename two scenarios of `report-render` in the main spec, because openspec refuses a renamed scenario in a delta: "A small p-value prints as a power of ten in a chart" becomes "A small p-value prints as a plain decimal in a chart", and "The p guide prints a power of ten" becomes "The p guide prints a small threshold".
