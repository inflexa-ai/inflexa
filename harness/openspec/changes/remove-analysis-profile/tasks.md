# Tasks

## 1. The evals
- [x] 1.1 A run of the profiler cases before the change
- [x] 1.2 The profiler cases build the seed, the scope, and the tree of an index root
- [x] 1.3 A run after the change, and `compare` shows no regression

## 2. The readers
- [x] 2.1 `readSessionProfiles` gives the index roots of the view, with no analysis
- [x] 2.2 The planner, the seed of a step, the run agent, and `inspect_data_profile` have one path

## 3. The body
- [x] 3.1 `ProfileSubject`, the trigger, the retry, the stop, the settle notice, and the inbox item go
- [x] 3.2 The activity emitter goes
- [x] 3.3 The scenarios of the body run with an index root: the pause of an outage, the lease, the readouts, the failures, the cancel

## 4. The surfaces
- [x] 4.1 `CoreRuntime.work`, the assembly, the inbox kinds, and the barrel
- [x] 4.2 The CLI readers (change of `cli/openspec`)

## 5. The database part
- [x] 5.1 `state/data-profile.ts`, the summaries of the profile, and the profile branch of the active work go
- [x] 5.2 The migration that drops the columns and ends the live workflows of both profiles, with its replay test

## 6. The documents
- [x] 6.1 `CONTEXT.md`, `CLAUDE.md`, and `README.md` name one data profile
