# Tasks

## 1. The database

- [x] 1.1 Add migration 22, `deleteAnalysis` with its `redact`, `deletePrunedAnchors` for the anchors only, and `wipeDeletedText`. Verify with the tests of `src/db/test`: a fault in the middle, an old size, the bytes of the two files, and a mutant for each rule

## 2. The store

- [x] 2.1 Add the delete of an analysis to the store: the queue, the anchor, the signature, the commit, the flush. Verify with `log_store.test.ts`: E1, E2, E6, E8, and two processes
- [x] 2.2 Give the answers for an analysis with no row (E7). Verify with `log_store.test.ts`

## 3. The callers

- [x] 3.1 Use it in the route of the delete and in the prune, and test the key first (E3). Verify with `analyses.test.ts` and `backstop.test.ts`
- [x] 3.2 Add `clearDeletedAnalyses` after each delete and at each start (E4, E5). Verify with its test: a failure keeps the row
- [x] 3.3 Start the cleanup only when its server has no work (E9b), and let a write of another process wait for it (E9a). Verify with `text_cleanup.test.ts` and `util.test.ts`

## 4. The texts

- [x] 4.1 Correct the two messages of the route, and the specs
