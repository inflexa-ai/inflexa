# Tasks

## 1. The evals
- [ ] 1.1 A run of the profiler cases before the change
- [ ] 1.2 The profiler cases build the seed, the scope, and the tree of an index root
- [ ] 1.3 A run after the change, and `compare` shows no regression

## 2. The readers
- [ ] 2.1 `readSessionProfiles` gives the index roots of the view, with no analysis
- [ ] 2.2 The planner, the seed of a step, the run agent, and `inspect_data_profile` have one path

## 3. The body
- [ ] 3.1 `ProfileSubject`, the trigger, the retry, the stop, the settle notice, and the inbox item go
- [ ] 3.2 The activity emitter goes
- [ ] 3.3 The scenarios of the body run with an index root: the pause of an outage, the lease, the readouts, the failures, the cancel

## 4. The surfaces
- [ ] 4.1 `CoreRuntime.work`, the assembly, the inbox kinds, and the barrel
- [ ] 4.2 The CLI readers (change of `cli/openspec`)

## 5. The database part
- [ ] 5.1 `state/data-profile.ts`, the summaries of the profile, and the profile branch of the active work go
- [ ] 5.2 The migration that drops the columns, with its replay test

## 6. The documents
- [ ] 6.1 `CONTEXT.md`, `CLAUDE.md`, and `README.md` name one data profile
