# Proposal

## Why

The `test (cli, windows)` job runs only `src/modules/staging/test/win32.test.ts` of the staging module. The pass, the link stage, the walk, and the source rules have no proof on native Windows, although the Local files must work there (`project-sources`, "The Local files work on native Windows"). The first full Windows run gave 32 failures: 30 from POSIX fixtures and 2 from a defect of the walk.

## What Changes

- The Windows job runs the full `src/modules/staging` directory.
- The staging fixtures use the native real path of the temporary folder, the drive root in place of `/`, and staged paths with `/`. A portable assertion runs on win32. Only an assertion or a test that needs a feature that win32 lacks is conditional, and the condition names the feature: a POSIX mode, a named pipe, or a name with a control character or a backslash.
- A shared test helper, `realTempDir`, makes a temporary folder by its native real path.
- `walkFiles` keys a folder by its `bigint` `(dev, ino)`. A Number cannot hold an NTFS file id above 2^53, thus two folders got one identity and the walk dropped the files of one of them.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

None. The `project-sources` spec already asks for the Windows behavior. The walk fix makes the code obey it.

## Impact

- `.github/workflows/test.yml`: the test command of the Windows job.
- `cli/src/modules/staging/test/`, and `cli/src/test_support/temp_dir.ts`.
- `cli/src/modules/staging/staging.ts`: `walkFiles` reads `bigint` stats.
