# Tasks

## 1. The verdict

- [x] 1.1 `src/verdict.ts`: the two questions, the two states, the new codes, and the facts
- [x] 1.2 One state for each key (K35), with a case of two signers and two folders of one key (K36)

## 2. The vectors

- [x] 2.1 `scripts/vectors/bundle.mjs`: the document, the receipts, and the consistency proofs, with no code of the kernel and of tlog
- [x] 2.2 One case for each relation, with the expected codes written by hand. No row of the base changes
- [x] 2.3 The test runs the new cases, and they fail before the code exists

## 3. The verifier

- [x] 3.1 The document: the second read and the fold
- [x] 3.2 The receipts
- [x] 3.3 The `operator` records: `recovery`, `successor`, the lost range, and the list of the verdict
- [x] 3.4 `src/verdict_text.ts`: the summary and the lines
- [x] 3.5 The old format

## 4. The tests over a whole bundle

- [x] 4.1 Each part goes away alone, also with a document and receipts
- [x] 4.2 One bit of each byte changes, also with a document, a consistency proof, and a head claim with two signatures (K38)
- [x] 4.3 One past each limit, and the bytes that the host gives (C26)
- [x] 4.4 Measure the time and the memory of the fold at the limit of the bytes
- [x] 4.5 The bundle that the code of the log service made
- [x] 4.6 One limit of the memory: a test for each kind that takes from it, and the peak of a hostile history of each kind in Node and in Bun
- [x] 4.7 The sections, the records of the operator, and the subjects take from it. The digest takes a list value by value

## 5. The front door and the text

- [x] 5.1 `src/index.ts`, the smoke test, and `README.md`
- [x] 5.2 `vectors/README.md`: the relations of the document, of a receipt, and of an `operator`, from the code. The state of a signature has the reasons of its key folder (K37)
- [x] 5.3 `CLAUDE.md` and `SPEC.md`
- [x] 5.4 The `file:line` of the map, and the proof that no row of the base changes
