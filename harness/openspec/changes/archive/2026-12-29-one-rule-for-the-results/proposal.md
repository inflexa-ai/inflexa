# Proposal

## Why

A page of an app said "Results 6" for 2 results, because its count held the scripts and the logs. Each app had a list of its own for the files that are no result, and the lists did not agree. No read of the harness gave the number.

## What Changes

- One rule of the harness tells which file of an analysis is a result. It is the same for a row and for a count.
- The paged read gives `results` beside `total`, and `isResult` on each entry. The grouped run count gives `results` beside `count`.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `artifact-manifest`: the rule, and its answer in the two reads.

## Impact

- `src/state/result-files.ts` and `src/state/outputs.ts`. There is no migration.
- `results` and `isResult` are necessary fields of `ArtifactPage`, `ArtifactPageEntry`, and `RunArtifactCount`. A host that builds one of these types, for example in a test, adds them.
- The rule adds work to the counts of the runs: 3 ms became 17 ms for 20 runs with 10,000 files. A page of an analysis with 50,000 files takes 80 to 90 ms, as before.
