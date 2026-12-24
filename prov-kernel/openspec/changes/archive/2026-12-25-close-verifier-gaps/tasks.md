# Tasks

## 1. The hint

- [x] 1.1 A test with the two kinds of a fork, each without `log/`, that fails before the change (`bundle.test.ts`)
- [x] 1.2 `isBeyondLoss` in `verdict.ts`, `checkpoint.ts`, and `verdict_text.ts`, with a test of a row that has the two kinds of a receipt

## 2. The memory

- [x] 2.1 A `replay` keeps only its range, with a test of the live heap
- [x] 2.2 The estimate of `fold.ts`, with a test of its upper and of its lower side, and of a new value and a new attribute in each entry
- [x] 2.3 40,000 random histories give the documents of the old fold
- [x] 2.4 The peak of a hostile bundle at the new limit is below 1.5 GB in Bun and in Node

## 3. The other gaps

- [x] 3.1 `isWhole` compares the counts, with `canonical.test.ts`
- [x] 3.2 A test of a page of `log/` above its maximum, and one of a limit of the memory that hides the records of the operator
- [x] 3.3 The lists in `spec.md`, `vectors/README.md`, and `bundle.ts`, and the comment of `pieces`

## 4. The end

- [x] 4.1 The tests, lint, typecheck, format, build, and smoke pass, and the program of the vectors gives the committed files
