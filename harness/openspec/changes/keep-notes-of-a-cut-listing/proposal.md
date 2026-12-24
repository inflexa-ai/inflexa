# Proposal

## Why

A sync of an index root deletes each item, note, and group that its listing does not name. A listing can stop at its ceiling, the host can refuse a later page, or the read of the metadata of a dataset can fail. Then the harness deletes notes of files that are still there. An agent wrote those notes, and no backup holds them.

## What Changes

- Only a complete listing with no error removes an item, a note, or a group.
- A page that the host refuses, or a page that fails, fails the listing. The refresh and the profile fail, and nothing changes.
- After a listing that stops at its ceiling, a refresh and a profile cover the listed files, and the files that the stored items name and the listing does not.
- When these stored files are more than a scan can hold, the refresh and the profile fail with the cause `too_large`, with no model call, and nothing changes.
- A dataset whose metadata did not read stays a dataset, with its item and its note.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `project-items`: when a sync can delete an item.
- `index-root-data-profile`: which files a refresh and a profile cover after a listing that is not complete.

## Impact

- Harness: `input-scan/scan.ts`, `input-scan/datasets.ts`, `tasks/stored-listing.ts` (new), `tasks/index-root-items.ts`, `tasks/data-profile.ts`, `state/items.ts`, `workspace/disk-files.ts`.
- Hosts: `IndexRootFactsRefusal` has the new kind `too_large`. A host that refuses a later page of a listing now gets a failed profile.
- Database: no migration.
