# Design

## Context

The first Windows run of the staging directory (PR 1112, run 50778944109) gave 454 pass, 10 skip, and 32 fail. The causes:

- `realpathSync` keeps the 8.3 name of the temporary folder (`RUNNER~1`). The code resolves the long name with the native realpath.
- `staged()` of `pass.test.ts` reads the disk with the separator of the platform.
- The rules tests name `/`. NTFS refuses `\n` and `\` in a name.
- `chmod` cannot lock a folder on win32, and the cleanup ran the `chmod` command.
- `walkFiles` keyed a folder by `${dev}:${ino}` of a Number `stat`. An NTFS file id above 2^53 rounds, thus a folder and its child got one key.

## Goals / Non-Goals

**Goals:** the full staging directory passes on `windows-latest`, and the POSIX job keeps each assertion.

**Non-Goals:** the other cli suites on Windows. The other test files that use `realpathSync(mkdtempSync(...))`.

## Decisions

- **A native real path in the fixtures.** `realTempDir(prefix)` gives `realpathSync.native(mkdtempSync(...))`. The code resolves paths with the native realpath, thus the fixture and the code agree on each platform. The alternative, a compare that ignores the 8.3 form, would weaken the assertions of the real path.
- **One assertion for both platforms where the fact is the same.** The root is `parse(top).root`: `/` on POSIX, the drive root on win32. The staged paths compare with `/`, the form of the records.
- **A skip names the missing feature.** A test of a POSIX mode skips on win32, because the spec sets no mode there. A name that NTFS refuses is left out of the list on win32 only.
- **`bigint` identities in the walk.** The source rules already use `stat(..., { bigint: true })`. The walk uses the same form. A Number cannot hold a 64-bit file id.

## Risks / Trade-offs

- [The test of many sibling folders proves the walk defect only when the file ids of the run exceed 2^53] → The Windows runner gave ids near 2.2e16, where a Number holds only each fourth value. The test makes 16 folders before their files, thus their ids are adjacent, and it failed on the runner before the fix (run 50798121269). A runner with ids below 2^53 cannot show the defect, and the test then proves only the walk.
- [The test of 1050 staged and removed files takes 4.7 s to 5.3 s on the Windows runner, at the default budget of 5 s] → The test has its own budget of 30 s. The page size is a constant of the product, thus a smaller count is out of scope.
