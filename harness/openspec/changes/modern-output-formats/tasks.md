# Tasks

## 1. The readers

- [x] 1.1 Decode gzip, brotli, and zstd pages, and name the compressions in the refusal. Verify with one test for each codec and one for LZ4.
- [x] 1.2 Read the header of a Parquet file with one function, and use it in the input scan and in `list_pinned_artifacts`. Verify with the tests of the scan and a test of the columns of a pinned Parquet table.

## 2. The evals

- [x] 2.1 Add the format cases (a table for a later step, a cell object, a deliverable for a person, a read of a Parquet table), each with its held-out twin. Verify that `bun test` of `evals/` passes.
- [x] 2.2 Run the baseline on the prompt before the change. Verify that the report is in `evals/results/`.

## 3. The rule

- [x] 3.1 Write the rule of the data formats into the step standards. Verify with a test of the composed prompt.
- [x] 3.2 Remove the output format from each `SKILL.md`, keep the key columns, and correct the R route of `.h5ad` in `omics-general`. Verify with a search for `CSV` in `skills/*/SKILL.md`.
- [x] 3.3 Run the candidate, and compare the format, the retries, the tokens, and the time. Verify with `bun run evals compare`.
