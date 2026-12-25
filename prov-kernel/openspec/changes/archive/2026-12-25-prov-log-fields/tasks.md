# Tasks

## 1. Tests that show the defects

- [x] 1.1 Two calls with one id in two turns give one activity today. The test fails before the fix
- [x] 1.2 Two calls that write the same bytes to one path give one generation, and the fold reports it as amended. The test fails with the id of today
- [x] 1.3 The audit does not find `{"mrn": "12345"}`. The test fails before the fix
- [x] 1.4 A text of 1 MiB or less can take seconds or minutes in the audit. The tests with the time limit fail before the fix
- [x] 1.5 The first form of the walk of the JSON text goes to a nested member two times for each level. The test with 24 levels fails before the fix

## 2. The kernel

- [x] 2.1 The identity of a file, and the facts of a read
- [x] 2.2 The key, the start time, and the step of an act
- [x] 2.3 `file_read` and `step_reads`, the folders of a run, and the models of a step and of a session
- [x] 2.4 The lineage model and `findFileEntity`
- [x] 2.5 The audit of JSON text
- [x] 2.6 The search of `names.test.ts` over each new name, and over the ids of the relations
- [x] 2.7 One table of the forms, for the builders and for the audit, with a test row for each kind of real text
- [x] 2.8 The search over each text of each event: no text that the kernel accepts is hidden from the audit
- [x] 2.9 The linear time of the audit, as a commit of its own
- [x] 2.10 `SPEC.md`, `CLAUDE.md`, and two cases at the end of `accept` in `vectors/fold.json`. No published case changes, and the golden document does not change

## 3. The proof

- [x] 3.1 Typecheck, lint, tests, build, and smoke of the kernel
- [x] 3.2 The typecheck and the provenance tests of the CLI pass with the linked kernel and with the published kernel 0.12.0
