## 1. The ledger

- [ ] 1.1 Add the table `cortex_downloads` and its accessors: write the rows of a call, find a complete request in a set of index roots, and read the sources of a set of files by path and hash.

## 2. The tool

- [ ] 2.1 Move the guarded request into its own module, with the retry, the resume, the byte limits, and the hash of the transfer.
- [ ] 2.2 Resolve the four sources: URLs, a GEO Series, a repository, and a curated dataset. Move the curated list from the CLI.
- [ ] 2.3 Hash, limit, and filter the entries of an extraction.
- [ ] 2.4 Add the port `projectDownloads` and the tool `download`: the plan, the ask, the placement, the notice to the host, the ledger, the reuse, the progress, and the event.
- [ ] 2.5 Bind the tool for the conversation agent and the executors.

## 3. The removal

- [ ] 3.1 Remove `download_ref`, `clone_github_repo`, `list_available_refs`, the reads and mounts of `/mnt/refs`, the settings, and `imports/`.
- [ ] 3.2 Remove the collection from the environment of `knowledge_recommend`.

## 4. The lineage

- [ ] 4.1 Emit the `download` session event in place of `clone-repository`.
- [ ] 4.2 Give a project input its source from the ledger at the reconcile of a step.
- [ ] 4.3 Show the source of a downloaded file in `list_files`, `file_stat`, and `workspace_search`.

## 5. The profile

- [ ] 5.1 Add `refreshIndexRootFacts`, and the mark of an undescribed group in the record and in each reader.
- [ ] 5.2 Remove the undescribed groups from the recipe before the absorb of a profile.

## 6. The prompts and the evals

- [ ] 6.1 Run the baseline of the eval subset.
- [ ] 6.2 Tell the agents where project files are, and that a download is a normal file. Change the skills and the documents that name the store.
- [ ] 6.3 Change the eval cases and run the candidate. Compare the two reports.

## 7. Verify

- [ ] 7.1 Run the typecheck, the lint, and the tests of the changed packages.
