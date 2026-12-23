# Tasks

## 1. The text form of a cursor

- [x] 1.1 Move the encoding and its checks from `state/timeline.ts` into `lib/cursor.ts` with `InvalidCursor`, and verify that the timeline tests pass with no change

## 2. The search

- [x] 2.1 Before the move, add tests of `workspace_search` that fix the hits of the agent: the order, the second search, the copies, and the marker over one shared data set. Verify that they pass on the code before the move
- [x] 2.2 Add `ReadScope` to `project-view.ts` and to `allows` and `view` of `read-access.ts`, and verify the scenarios of `project-read-view` with tests
- [x] 2.3 Answer the scope of a project in the port of the CLI, and verify it with a test over its database
- [x] 2.4 Give `searchFiles` the reach `project` with an optional own analysis, a total order, and the position to start after, and verify the pages with tests over the database
- [x] 2.5 Write `searchReadableFiles` in `workspace/file-search.ts`, call it from the tool, and delete the moved code. Verify that the tests of 2.1 pass with no change
- [x] 2.6 Verify each scenario of `project-file-index` through the function: the unreadable analysis, its copy in a drive in both cases, the pages, the types, the bad cursor, and no model call
- [x] 2.7 Export the function and its types from `index.ts`, and verify the import from the package root with a test

## 3. The count of the dataset files

- [x] 3.1 Add `queryDatasetTotalsByAnalyses` to `state/analyses-metrics.ts`, export it, and verify the scenarios of `project-items` and the count of the statements with tests over the database

## 4. The notes of a list of paths

- [x] 4.1 Add `queryFileNotes` to `state/file-notes.ts`, export it, and verify each scenario and the count of the statements with tests over the database

## 5. The preferences

- [x] 5.1 Replace `loadUserPreferences` with the bounded read, and verify the active ones, the order, and the position with tests over the database
- [x] 5.2 Use the same rule of an active row in the write of a preference, and verify that its tests pass with no change and that a write beside 10,000 rows of one person is linear
- [x] 5.3 Read the card and the recall through it, and verify the scenarios of `memory-module`
- [x] 5.4 Give `about-me` a required limit and a cursor, remove its `since`, and verify the pages, the clamp, and the bad cursor

## 6. Integration

- [x] 6.1 Run the lint, the types, and the tests of the changed packages of the harness and the CLI, with the harness linked into the CLI
- [x] 6.2 Measure the reads on large data, and write the sizes and the numbers into the design

## Workflow follow-up

- Sync the specs and archive the change after the reviews.
