# Proposal

## Why

`inflexa prune` deletes the records of folders that are gone, and it cannot be undone. It holds no lock, thus another write can land after the purge and leave a row that nothing deletes. It reads each failure of the look at a folder as "gone", for example a missing permission or a stale mount. An analysis that a person makes during the purge goes with its anchor.

## What Changes

- A prune holds the locks of the projects of the analyses that it deletes.
- Under the locks, it looks at its folders and analyses one time again, with a limit of time.
- Only an answer that nothing is at the path means that a folder is gone. Each other answer keeps the records of that anchor, and the command names the place.
- A line has a warning when the folder can still be there. A run with no terminal deletes only the lines with no warning.
- A prune deletes only the analyses that it read under the locks.
- The delete of all analyses of an anchor (`deleteAnalysesForAnchor`) goes, because it has no user any more.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `move-backstop`: the locks, the second look, the meaning of "gone", the warnings, and the extent of the delete.
- `data-model-db-access`: the delete of all analyses of an anchor goes.

## Impact

- `cli/src/server/routes/anchors.ts`, `cli/src/modules/anchor/backstop.ts`, `cli/src/lib/fs.ts`, `cli/src/client/commands/anchors.ts`, `cli/src/db/primary_mutation.ts`.
- The route gets the optional fields `accepted`, `warnings`, and `kept`. A client that does not know them keeps each anchor with a warning, thus `API_VERSION` stays. `pruned` names only the anchors that are deleted.
