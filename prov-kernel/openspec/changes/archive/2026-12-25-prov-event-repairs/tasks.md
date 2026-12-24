# Tasks

## 1. Tests that show the defects

- [x] 1.1 `x "A B"` and `x A B` give one text today. The test fails before the fix
- [x] 1.2 One file with two sources gives one derivation today. The test fails before the fix
- [x] 1.3 `auth0|a.b` and `auth0_a_b` give one agent today. The test fails before the fix
- [x] 1.4 Two datasets with a `|` in a field give one source today. The test fails before the fix
- [x] 1.5 A search over each combination of some short texts finds two facts with one name, for a person and for a source. The test fails before the fix

## 2. The kernel

- [x] 2.1 Delete `input_added`, `input_removed`, `ProvInputRef`, `inputQName`, and the email of the `user` actor
- [x] 2.2 The shell text of the arguments, and the audit of its text with no quotes
- [x] 2.3 The id of the derivation holds the source
- [x] 2.4 The lineage model gives one edge for two derivations with the same ends
- [x] 2.5 Two persons never have one agent, and two sources never give one entity
- [x] 2.6 `SPEC.md`, the golden document, the stored document of the kernel 0.12.0, and two cases at the end of `accept` in `vectors/fold.json`. The test of the deltas uses the new cases, and the old ones stay as input of the fold

## 3. The CLI

- [x] 3.1 Remove the re-export, and give the tests of old inputs and emails a stored form
- [x] 3.2 The typecheck and the provenance tests pass with the linked kernel and with the published kernel 0.12.0

## 4. The proof

- [x] 4.1 Typecheck, lint, tests, build, and smoke of the kernel. The smoke audits an argument of 20,000,000 characters, because only node shows a pattern that recurses
