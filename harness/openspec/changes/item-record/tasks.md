# Tasks

## 1. The tables (database task)

- [x] 1.1 Migration: `cortex_items`, `cortex_file_notes`, `cortex_analysis_projects`, the copy of the old rows, `cortex_downloads` again, the profiles of the drives `pending`, and the old tables gone. Verify with a test that migrates real rows of each kind of the last release, and with a second run of the migration
- [x] 1.2 `state/items.ts`: the types of the design, the write of a step, of a session file, and of a page of a listing, each read of the readers, the delete by paths, and the move of a thread. Verify with a test of each scenario of `project-items` that needs no listing, and of the paged read in `artifact-manifest`
- [x] 1.3 `state/file-notes.ts`: the replace with its generation, the upsert of the notes of a step, and the names of the groups. Verify with the tests of the replace, two overlapping replaces included
- [x] 1.4 The search statement over items and notes, with the output places. Verify with each scenario of the search in `project-file-index`, and with a measurement on 50,000 items and notes, before and after, with `EXPLAIN (ANALYZE, BUFFERS)`
- [x] 1.5 `state/downloads.ts` with the version and the size, and the row of the index root as its parent. Verify with its test file, and with a file that became a member of a dataset

## 2. The items of a drive

- [x] 2.1 `syncIndexRootItems` over the listing, and its use in the trigger, the next attempt, and the refresh. Verify that the two failing tests of the empty profile pass, and with each scenario of "The items of a drive follow its listing"
- [x] 2.2 The files of a known analysis stay out of the menu, the facts, and the partition. The sync copies their columns from the items of the analysis. Verify with a scripted model that gets no call for 40 new outputs, and with the columns of the drive items
- [x] 2.3 The profile writes notes, groups, and the columns that it read. Verify with the tests of the profile index
- [x] 2.4 The removal of an index root. Verify with a sync that ends after the removal

## 3. The files of an analysis

- [x] 3.1 The registration of a step writes the items with their columns, and the notes land after it, also with no embedding. Verify with a failing embedding provider
- [x] 3.2 The session files, the synthesis, the methods, the pin, the briefing, the summaries, the counts, the purge, and the memory links on the items. Verify with the test file of each one
- [x] 3.3 The check of a synthesis is always on. Verify with a run whose embedding failed
- [x] 3.4 The reconcile and the downloads name a version. The reconcile compares the version now. Verify with the scenarios of `exec-provenance-lineage`, a change with no trigger included, and with the CLI bridge on the real output of the reconcile
- [x] 3.5 The output place in `ProjectView`, `workspace_search` on it. Verify with one drive, two projects, one output, over the storage double, and with a sibling past the list

## 4. The datasets

- [x] 4.1 The detection from names and bounded reads, used by the sync and by the scan. Verify with each scenario of "A dataset of a drive is one item"
- [x] 4.2 The menu and the notes take a dataset as one thing. Verify with a profile of a drive that holds a store of 500 chunks: the menu names one item

## 5. The end

- [x] 5.1 Delete the three accessor modules, the move of the old index, the raw tier, and `includeRaw`, and name the new tables in each spec, comment, and document. Verify with a search for each old name that gives only migrations
- [ ] 5.2 Run the touched eval cases before and after, and write the examples of a search and of a profile. Verify that no case is worse
- [ ] 5.3 Run the suites of the harness, the CLI, and the evals

## Workflow follow-up

- Sync the specs and archive the change of the harness and of the CLI in the last commit.
- Give the new table name for the SQL of the timeline to the managed host.
