# Tasks

## 1. The staging state

- [x] 1.1 Migration 17 with `staged_files (path, version_tag, size_bytes, sha256, staged_at, source_id)`, and its queries. Verify with a migration test and with the byte order of the pages for a path past the BMP
- [x] 1.2 The pass and the queue on these queries. Verify with the test files of the pass and of the queue

## 2. The harness surface

- [x] 2.1 The view port gives the output place. Verify with the test of the port
- [x] 2.2 The routes of the artifacts, the runs, and the file browser on the items. Verify that their tests pass with no change of an expected answer
