# Design

## Context

`runProfileBody` runs one path for a `ProfileSubject`. Two subjects exist: the analysis and the index root. The trigger, the ledger, the stop, the pause for a person, the inbox item, and the settle notice exist for the analysis only.

Who starts the profile of an analysis: a search of the CLI finds no call of a trigger. The managed host starts it from one edge that its redesign removes. The evals build its seed, and nothing else of it.

## Decisions

### D1. Delete, do not port

The profile of an analysis goes whole, with its ledger. A reader that finds no profiled index root says that no profile exists.

*Alternative:* keep the fallback of the readers for stored profiles. It keeps the ledger, its type, and one branch in each reader for data that nothing refreshes.

### D2. The subject type goes with the second subject

One subject is left, thus `ProfileSubject` and its callbacks go. The body names the steps of the index root directly. `tasks/index-root-profile.ts` holds the trigger, the end, and the removal. `tasks/data-profile.ts` holds the body and the submission tool.

### D3. Only an outage pauses a profile

An index root profile never waits for a person (`resumable: false`), and this stays. A cause that needs a person fails the profile, and the next trigger starts it again. Its pause row names the index root, thus no list of an analysis shows it. `WorkKind` keeps `profile`, because the pause row uses it.

### D4. The activity stream goes

The harness wrote phases and phrases for a reader that followed the profile of an analysis. No surface shows a profile. The workflow still writes the parts of its pause and of its lease, because the shared code of the pause and of the lease writes them for each consumer.

*Alternative:* keep the emitter for a future reader. Each emission is two stream writes and one clock read in the body, with no reader.

### D5. What stays from the earlier releases

- `DATA_PROFILE_RUN_LITERAL` stays. The run frame of an index root profile uses it, and the usage ledger of a host counts by it.
- A purge of an analysis still deletes the workflows of the id namespace `dataprofile:{analysisId}:`. Their ended rows stay in the workflow ledger, and they hold data of the analysis.
- A stored inbox item of the kind `profile.ended` needs no entry in the registry. An item with no entry reads as its kind and its payload.
- The file tools still refuse a write into `data/inputs/`. The files of an earlier release can be there.

### D6. The database part

One migration drops the columns `data_profile_*` and `seed_input_count` of `cortex_analysis_state`. It also ends each live workflow of the names `data-profile` and `index-root-profile`, and it sets the rows of the running index root profiles to `pending`, before DBOS recovers a workflow. The body of a profile loses its stream writes, thus a workflow of the earlier code cannot replay it. An earlier migration ends such workflows too, but a database of a developer or of a test environment can have run it already. The queries of `state/data-profile.ts`, of `queryDataProfileStatusByAnalyses`, and the profile branch of `queryWorkByAnalyses` go in the same change.

## Risks

- **A host still calls a deleted function.** Each one is an import of the barrel, thus the typecheck of the host fails before its release.
- **A host reads a dropped column with SQL of its own.** A typecheck does not find it. The CLI has one such query (`server/durable_work.ts`), and its tests run on the migrated schema. The managed host has one in its reconcile of the profile, which goes.
- **The seed of the profiler changes in the evals.** The cases profile an index root and not an analysis. They run before and after the change.
