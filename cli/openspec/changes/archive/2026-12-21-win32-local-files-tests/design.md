# Design

## Context

See proposal.md. A rename onto a staged file that another handle holds fails on win32 with `EBUSY` or `EPERM`. The pass then counts the file as `copy_failed` and clears its hash.

## Goals / Non-Goals

**Goals:** a Windows proof of the scenarios "A staged file in use is tried again", "A win32 item keeps the case of the disk", and "A drive root is refused".

**Non-Goals:** the other route tests on Windows.

## Decisions

- **A replace by a rename makes the pass rename onto the held name.** An edit in place keeps the file id, and a link stage then renames nothing.
- **The route test builds its own boot.** On Windows, a process that imports `test_support/server.ts` ends with exit code 127 after the import. Thus the test does not use `idleBoot`.

## Risks / Trade-offs

- [The tests run only on Windows] → The Windows job runs them on each pull request.
