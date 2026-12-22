# Tasks

## 1. The note

- [x] 1.1 Add `contracts/file-notes.ts` (kinds, note, targets) and its schema, and remove `contracts/profile-vocabulary.ts`; a schema test refuses an unknown kind, a count, and an empty group
- [x] 1.2 Resolve targets against a scan in one function for a profile and a step; tests cover each target, the overlap of two groups, a file inside a group, a dataset, and the values of a slot

## 2. The profile

- [x] 2.1 New record in `contracts/data-profile.ts`, new submission schema, and the resolver over targets; the partition tests stay green on the new shape
- [x] 2.2 Read the values of a named column on the host; tests cover a CSV, a missing column, and a file that is no table
- [x] 2.3 Replay stored targets in the absorb and in the facts of an index root; the absorb tests stay green on the new shape
- [x] 2.4 Remove the lease of the body and the replay path of the earlier order; a test profiles an HDF5 file and no lease starts
- [x] 2.5 Rewrite the prompt of the profiler and its seed; the prompt test proves that the kinds come from the list
- [x] 2.6 The orientation, the inspect tool, and the index rows over items; tests give each path, note, and warning

## 3. The outputs of a step

- [x] 3.1 Ask for notes over the sets of the manifest; tests cover one group of equal files, an `.h5ad`, and an output with no note
- [x] 3.2 One index row for the note of a group, and the tier by the note; tests search for them

## 4. The stored state

- [x] 4.1 Migration: clear the old profiles, end their workflows, and admit the row type of a group of outputs; a test runs it over rows of the earlier shape

## 5. The consumers in this repository

- [x] 5.1 Move the fixtures of `evals/` and `cli/` to the new record; both typechecks and suites pass
- [x] 5.2 Update `CONTEXT.md` and `CLAUDE.md` where they name a removed thing
- [x] 5.3 Run the evals again on the same cases, compare the pass rate, the tokens, and the time with the baseline, and commit the report
- [x] 5.4 Give the size of the prompt and of an average answer, and one real profile and one real step, before and after
