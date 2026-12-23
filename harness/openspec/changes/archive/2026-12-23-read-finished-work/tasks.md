# Tasks

## 1. The items

- [x] 1.1 Set `changed_at` when a second write of a written item changes its content, and verify with a database test for a step, a session, and a synthesis
- [x] 1.2 Add the read of the written items from before the start of a step, which gives the item of a file or of the dataset that holds it, and verify with a database test of a file, a member, a file beside the members, a late item, and an item of another analysis
- [x] 1.3 Verify with `EXPLAIN` on 50,000 items that the read uses the key of the table

## 2. The summaries (B1)

- [x] 2.1 Write the test that shows the bug: a retry whose reused step is only in the storage gets a seed with no word about it. Run it and keep the failure
- [x] 2.2 Read the summaries through the read access, with the missing steps in the answer, and verify with the test of 2.1 and a test of a failed read
- [x] 2.3 Name a completed step with no summary in the seed, in the steps-ended item, and in the log, and verify with a test of each
- [x] 2.4 Let the two steps of the run workflow that read summaries run again after a failed read, and verify with a host whose first read fails

## 3. The lineage (W1)

- [x] 3.1 Write the tests that show the bug: an input of an earlier run and an input of a sibling, each only in the storage, lose their edge. Run them and keep the failures
- [x] 3.2 Add the second pass for the reads that the disk does not hold, and verify with one test for each scenario of the two specs
- [x] 3.3 Update the table of outcomes above the reconcile, and verify that each row has a test

## 4. The synthesis (W3)

- [x] 4.1 Read the synthesis records through the read access, and verify with a record that is only in the storage
- [x] 4.2 Pin a report through it, with the session from the spawn and from the gateway, and verify with the scenarios of the pin
- [x] 4.3 Give the synthesis to the memory, remove its read of the file, and verify that a record that does not read gives a warning and no fold
- [x] 4.4 Move the route of the local server to the new read, and verify with its route tests on a real folder

## 5. The rest

- [x] 5.1 Remove each `resolveWorkspaceRoot` that no code reads any more, and verify with the type check
- [x] 5.2 Update `CONTEXT.md` and the comments that say that the harness reads these files from the disk, and verify with a search
- [x] 5.3 Run the tests of the changed packages, the type checks, and the lints of the harness and the CLI
