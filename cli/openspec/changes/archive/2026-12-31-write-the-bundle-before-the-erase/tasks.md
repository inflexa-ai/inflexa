# Tasks

## 1. The store

- [x] 1.1 Add the read of the stored document of a snapshot to `primary_query.ts`. Verify with a test in `src/db/test`: the text and its SHA-256, and `null` for an analysis with none
- [x] 1.2 Add `proveHistory` to the store (B4, B5, B6). Verify with `log_store.test.ts`: the parts verify for one tree, an append of another process between the two reads, a damaged tree, and an anchor that the log does not contain. Each one gives its error, and the log and the anchor do not change
- [x] 1.3 Compare the exported leaf in the delete (B3). Verify with `log_store.test.ts`: an entry before the plan, one between the signature and the commit, and a first entry. Each test fails when the comparison is not there

## 2. The writer

- [x] 2.1 Add `writeBundle` in `src/modules/prov/bundle.ts` (B4, B6, B7, B8, B10, B11). Verify with `bundle.test.ts`: each scenario of `prov-bundle`, with the verifier of the kernel, and a fault at each write, each flush, and the rename
- [x] 2.2 Do the measurement of B11 again with the real writer and a real log, for 100,000 entries. Record the time, the peak of the memory, and the longest stop of the event loop in the design

## 3. The callers

- [x] 3.1 Add `keepHistory` (flush, then the bundle or the old document, B12, B13), call it in `deleteLadder` before the disposal, give its head to the erase, and flush the move (B1, B2, B3). Verify with `analyses.test.ts`: each scenario of `analysis-service`, with a real log and a real folder
- [x] 3.2 Write no export in a delete with the files, and remove the earlier ones from `deleted-analyses` (B9). Verify with `bundle.test.ts`: each file of a person and each export of another analysis stays, and no link is followed. Verify with `analyses.test.ts`: "The person changes the decision"
- [x] 3.3 Call `keepHistory` for each analysis in `reclaimDeadAnchors` before the first purge, and give each head, also `null`, to its delete (B1, B2, B3). Verify with `backstop.test.ts` and `anchors.test.ts`
- [x] 3.4 Name the path of the history, its gaps, and a slow delete in the TUI and in `inflexa prune`, and the removal in the question before a delete with the files (B12). Verify with `commands.test.ts` and with `anchors.test.ts` of the commands
- [x] 3.5 Take `EINVAL` of the flush of a folder as "nothing to flush". Verify with `fs.test.ts`

## 4. The texts

- [x] 4.1 Correct the comments of `deleteLadder`, of `DeleteExportOutcome`, and of `reclaimDeadAnchors`, and add "that erases" to E8 of the archived map of the erase (T181)
- [x] 4.2 Run the whole path one time with entries in the log, over a real HTTP server, a real Postgres with the tables of the harness, and the `inflexa prune` command: a delete with the files kept, a delete with the files, and a prune. Verify each bundle with `verifyBundle`

## 5. The review

- [x] 5.1 Compare the old document and the memory of the recorder in the erase, and flush the log before the signature of a proof (B3, B14). Verify with `prov_log_schema.test.ts`, `projects.test.ts`, and `log_store.test.ts`
- [x] 5.2 Write the old document with the writer of a bundle, and make no folder of a workspace again (B7, B13). Verify with a fault at each write in `bundle.test.ts`
- [x] 5.3 Leave only the histories of the analyses whose delete started, and name them in each answer (B15). Verify with `anchors.test.ts` of the routes
- [x] 5.4 Verify a bundle of a real log with `inflexa prov verify-file` and a trust file. Verify with `bundle.test.ts`

## 6. The step back after the second round

- [x] 6.1 Ask the memory of the recorder in the synchronous step of each commit of the erase (B3). Verify with `log_store.test.ts`: a record during each signature
- [x] 6.2 Make `history` and `legacy` with no parents (B7). Verify with `bundle.test.ts`: the workspace goes away before each folder, and a fault at each write in the two places
- [x] 6.3 Remove the history of an analysis that stays for sure, and call no such analysis deleted (B15). Verify with `anchors.test.ts` and `analyses.test.ts` of the routes: three tries, a skipped anchor, and anchors that stay
- [x] 6.4 Take "no row" as a normal state, and make no document in the place of a stored one (B16). Verify with `bundle.test.ts`, `anchors.test.ts`, and `analyses.test.ts`
- [x] 6.5 Name the file of an old document in the answer of a delete. Verify with `analyses.test.ts`: `legacyReasonsOf` reads the path of the answer
- [x] 6.6 Find a link in the place of `deleted-analyses` before the first step of a delete with the files (B9). Verify with `bundle.test.ts` and `analyses.test.ts`
- [x] 6.7 Give each export in `deleted-analyses` the random id of its write as its name, thus a stopped prune or delete removes only its own folder (B1, B7). Verify with `anchors.test.ts` of the routes: "A stopped prune and the history of another process"
