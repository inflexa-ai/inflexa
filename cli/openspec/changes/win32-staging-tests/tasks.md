# Tasks

## 1. The Windows job

- [x] 1.1 Run `src/modules/staging` in `test (cli, windows)`. Verify: the job lists each staging test file.

## 2. The fixtures

- [x] 2.1 Add `realTempDir` in `src/test_support/temp_dir.ts`, and use it in the staging tests. Verify: no 8.3 path in a Windows failure.
- [x] 2.2 Compare the staged paths with `/`, and use the drive root in place of `/`. Verify: the pass and rules tests pass on Windows.
- [x] 2.3 Make only the POSIX mode and named pipe parts conditional, through `noPosixModes` and `noNamedPipes`. Verify: `bun test src/modules/staging` passes on macOS with each assertion.
- [x] 2.4 Give the test of 1050 files a budget of 30 s. Verify: the test passes in the Windows job.

## 3. The walk

- [x] 3.1 Add a walk test of 16 sibling folders. Verify: it fails on Windows before 3.2.
- [x] 3.2 Key a folder of `walkFiles` by its `bigint` `(dev, ino)`. Verify: the Windows job passes.
- [x] 3.3 Key a folder through `folderIdentityOf`, with a unit test of two NTFS ids that round to one Number. Verify: the test fails when the key uses a Number, on each platform.
