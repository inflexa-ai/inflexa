# Tasks

## 1. The kernel

- [x] 1.1 Set the peer range `^0.7.0` and the development pin `0.7.0`. Verify: `bun install` gives one copy of tsprov.
- [x] 1.2 Freeze a document, its signature, and its lineage from tsprov 0.6.0, and add the test that opens, verifies, and derives it.
- [x] 1.3 Extend the golden history, regenerate the golden document, and add the test of a snapshot and a tail at each point. Verify: the test fails with tsprov 0.6.0.
- [x] 1.4 Update the tests that compare a number in the JSON text.
- [x] 1.5 Update `SPEC.md`, `CLAUDE.md`, and the comments that state the merge of anonymous relations.

- [x] 1.6 Make the PHI audit independent of the form of a number and of equal anonymous relations. Verify: the audit of the two forms gives equal findings, and the test fails before the fix. A text that is not a number is inspected for each type.

## 2. The comparator of the CLI

- [x] 2.1 Accept a duration as a number and as canonical text. Verify: the golden document has no violation, and text that is not a canonical integer is refused.

## 3. The harness

- [x] 3.1 Remove the dependency, and correct the reason and the message of the import ban. Verify: the build, the lint, and the type check pass.
