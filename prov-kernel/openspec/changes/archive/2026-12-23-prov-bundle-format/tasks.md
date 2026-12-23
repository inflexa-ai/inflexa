# Tasks

## 1. The program of the vectors

- [x] 1.1 Move the saved program into `scripts/vectors/`: one module for each vector file, the field table, and one library with its own canonical form. Remove the names of the reviews. Verify: `node scripts/vectors/generate.mjs <directory>` writes four files that are equal to the committed files of the base, byte for byte.
- [x] 1.2 Write `src/test/vector_generator.test.ts`: it runs a copy of the program, and it compares each file. Verify: the test fails when one byte of a committed file changes, and when a committed file has no source.

## 2. The absent vectors and the type `replay`

- [x] 2.1 Add the absent rows of `predicates.json` and `leaf-record.json` at the end of their lists: the empty and the null fields of a `gap`, the `gap` with a long `eventId`, the empty `owner`, the retry in another analysis (the test appends each entry to the analysis of its own predicate), the head claim as an entry, the chain with only a wrong `prevLeafIndex`, and the leaf record with a byte that is not UTF-8. Verify: `vectors.test.ts` passes, and each row of the base is there with no change.
- [x] 2.2 Add `replay` to `src/predicates.ts` and to the field table, with the rule between the two leaves. Verify: its vectors fail before the change of `src/predicates.ts` and pass after it.

## 3. The leaf record from bytes

- [x] 3.1 Add `readLeafRecord` to `src/leaf_record.ts` and export it. Verify: a test shows the reasons for a byte order mark and for a wrong byte in each line, and the byte order mark passes with the usual decoder.

## 4. The contract

- [x] 4.1 Write the head claim and the bundle into `vectors/README.md`, with the start of `order`, the type `replay`, and the use of the program. Add each open relation to "Open until the verifier". Verify: a check of the example bundle of the log service against each rule of the text finds no difference.
- [x] 4.2 Name the new content in `CLAUDE.md` of the package. Verify: no document of the package points to a section that is gone.

## 5. Integration

- [x] 5.1 Run the typecheck, the lint, the format check, the tests, the build, and the smoke script of the package. Verify: each one passes.
