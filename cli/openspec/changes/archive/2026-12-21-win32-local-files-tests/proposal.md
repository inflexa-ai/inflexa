# Proposal

## Why

The Windows job had no test of a pass with a staged file in use, and no test of the add route of the Local files (issue #1122). The `project-sources` spec gives these scenarios for native Windows.

## What Changes

- A Windows test runs a pass while another handle holds a staged file, then a pass after the release.
- A Windows test runs the add route for the case of the disk and for a drive root.
- The Windows job runs `src/server/routes/test/sources_win32.test.ts`.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

None. The tests prove requirements that the `project-sources` spec already gives.

## Impact

- `cli/src/modules/staging/test/win32.test.ts`, `cli/src/server/routes/test/sources_win32.test.ts`, and the Windows job of `.github/workflows/test.yml`.
