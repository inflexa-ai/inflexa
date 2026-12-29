## Why

Two persons, or two windows of one person, can open one region of a file and save it. The later save replaced the earlier one, and nobody saw it.

## What Changes

- **BREAKING**: `updateFileRegion` and `UpdateFileRegionSchema` require `updatedAt`, the text of the region that the person had open. The statement of the write compares it, and another version writes nothing and gives `stale_revision` with the region as it is now.
- Each change moves `updatedAt` by at least 1 ms, thus two versions never look the same.
- A change with no correct `updatedAt` has the message `Reload the page`, and `reloadMessageOf` gives it to each host.

## Capabilities

### Modified Capabilities

- `file-regions`: a change of a region names the version that it builds on.

## Impact

- `src/contracts/file-regions.ts`, `src/state/file-regions.ts`. No migration.
- Each host with a route for the change of a region, and each app. An older app gets 400 for a change, thus the host and its app go out together.
