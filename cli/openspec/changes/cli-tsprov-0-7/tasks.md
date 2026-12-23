# Tasks

## 1. The pins

- [x] 1.1 Set the three pins in `package.json` and update `bun.lock`. Verify: an install with the frozen lock file holds one directory `@inflexa-ai/tsprov`.

## 2. Stored documents

- [x] 2.1 Add the route test of a stored document of 0.6.0: verification, lineage, run summary, and a write that continues its chain. Verify: it passes with the new pins. With the old pins, only two labels differ, which prov-kernel 0.12.0 adds.
- [x] 2.2 Compare the rewrite of the pre-kernel fixture with its numbers as text. Verify: the test fails with the new pins before the change of the test.

## 3. The comparator

- [x] 3.1 Accept a duration as canonical text only. Verify: the test that refuses a number fails before the change.

## 4. The PROV-N export

- [x] 4.1 Convert a stored text through one function that returns a `Result`, and name PROV-JSON in the message of the route. Verify: the export test and the delete test fail before the change.
- [x] 4.2 Test the PROV-N export of the stored document of 0.6.0.
- [x] 4.3 Remove `@types/luxon`. Verify: the type check passes.

## 5. Checks

- [x] 5.1 Lint, type check with the linked harness and kernel, and the changed test files.
- [x] 5.2 One run of the crash recovery suite.
