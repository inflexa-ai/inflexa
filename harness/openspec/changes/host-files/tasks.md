# Tasks

## 1. The port

- [x] 1.1 `workspace/host-files.ts`: the types, the bounds, and the check of an answer (count of the ranges, count of the bytes); tests for a short answer and a failed range
- [x] 1.2 `workspace/disk-files.ts`: `createDiskFiles` over `openBelow` and `listBelow`; tests for the version, the pages, and a write during a read
- [x] 1.3 A double of a storage: a small HTTP server with pages, opaque cursors, signed ranges, and versions, and a host that merges it with a disk; the same cases run against the disk and against it
- [x] 1.4 The merge: the disk wins for a step folder, and the cursor holds the step folders that the disk gave; tests with a move between two pages and between two reads

## 2. The access component

- [x] 2.1 `ReadAccess` lists, finds, and reads through the port, and it tries one time more after `changed`; `open`, `openEach`, `hostRoot`, and `absolute` go
- [x] 2.2 `WorkspaceFilesystem` reads lines and bytes as ranges; the presigned fallback goes with its helpers, and `workingDir` is a canonical path

## 3. The callers

- [x] 3.1 The scan: one recursive listing, and the first bytes of one file of each set
- [x] 3.2 The headers, the named columns, and the columns of the index rows as batches of ranges; a Parquet header from its footer
- [x] 3.3 The report: the identity by version, the hash and the cells through ranges, the figures, and the columns of the pinned artifacts
- [x] 3.4 `grep` and `list_files` with their limits and how to continue; `file_stat`, `run_template`, and the import of an item through the listing
- [x] 3.5 The CLI: `createWorkspaceDiskFiles` at the composition root, and `artifact_open.ts` with the decision of `ReadAccess` and its own open

## 4. The proof

- [x] 4.1 The count of requests and bytes against the double: a listing of 5,000 files, the first lines of a file of 1 GB, and the profile of a drive with 3,000 files
- [x] 4.2 Remove what no caller uses, and update `CONTEXT.md` and `CLAUDE.md` where they name a removed thing
- [ ] 4.3 The evals that the change of the scan touches, one time before and one time after
