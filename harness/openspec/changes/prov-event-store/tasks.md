# Tasks

## 1. The table

- [ ] 1.1 Add the migration of `cortex_prov_events` with its indexes, and verify with a test that the table exists after `initCortexState`
- [ ] 1.2 Add `src/state/prov-events.ts` (insert, number, read a page, make a gap, mark as sent, list the waiting analyses), and verify each statement with a test on Postgres, with the two processes of I5
- [ ] 1.3 Name the table in the comment of `src/state/purge-analysis.ts`, and verify with a test that a purge keeps the rows

## 2. The recorder

- [ ] 2.1 Add `record` and `recordIn` in `src/provenance/recorder.ts`, and verify the rules L1, L4, L5, L6, L14, and I9 with tests
- [ ] 2.2 Add the loop that numbers, signs, appends, and marks, and verify the rules I5, I7, L8, L9, and L10 against the in-memory log of the kernel
- [ ] 2.3 Measure the insert, the numbering, and the size of a sent row with 3,343 facts, and put the numbers into the pull request

## 3. The boot

- [ ] 3.1 Add the option `provenanceLog` to `bootHarness`, start and stop the recorder, and verify the order with a test in `boot.test.ts`
- [ ] 3.2 Export the types of the option from `src/index.ts`, and verify with the typecheck, the build, and the smoke test
- [ ] 3.3 Add the recorder to `CONTEXT.md` beside the other host interfaces, and verify that each name in the text exists
