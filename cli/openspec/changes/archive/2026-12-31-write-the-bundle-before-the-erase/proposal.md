# A delete that keeps the files writes a signed bundle before the erase

## Why

A delete of an analysis erases its entries from the provenance log. After that, nothing can give the signed history back. A person who keeps the files keeps the results, and must keep the proof of how they were made too. Today such a delete can go on with no export: with `export=none`, with an absent folder, and in a prune. This must end before the CLI starts its log.

## What Changes

- A new writer makes the bundle of an analysis: the files of `prov-kernel/vectors/README.md`, "The bundle". A person with the public key of the CLI can verify it with `inflexa prov verify-file`, with no network and no database. The old signed document of the analysis goes into the same folder.
- A delete that keeps the files writes the bundle first, when the analysis has an entry in the log. It does this with each `export` value and also for an absent or a lost folder. The erase starts only when the bundle is on the disk and the verifier of the kernel read it back.
- Another analysis that keeps its files and has no folder to hold its export gives its old signed document to the data folder. Today a delete of an absent folder and a prune lose that document.
- When the recorder left a gap in the history, the bundle and the message say so.
- A delete that takes longer than some seconds tells the person that it still works.
- The erase refuses when the database got something newer of the analysis after the export: an entry of the log, or a version of the old document. It also refuses when a record waits in memory.
- A prune writes the history of each analysis before its first purge. A damaged signing key refuses a prune of an analysis with a history, because no signed export can leave with that key. A prune that stops removes each history that it wrote for an analysis that stays.
- A delete with the files writes no export any more, also for a lost folder, and it removes each export of that analysis from the data folder. The person gave the history up with the files.
- An analysis with a folder and with no entry in the log keeps the export of today. No code writes an entry today, thus no person sees a bundle before the CLI starts its log.

## Capabilities

### New Capabilities

- `prov-bundle`: the bundle that the CLI writes, its check, and its place.

### Modified Capabilities

- `prov-log`: the proof of the newest leaf of an analysis, and the erase that compares the exported leaf.
- `analysis-service`: what each delete exports.
- `move-backstop`: the history of a prune.
- `prov-signing`: a file system that has no flush of a folder.

## Impact

- `src/modules/prov/bundle.ts` (new), `src/modules/prov/log_store.ts`, `src/db/primary_query.ts` (the read of the stored document of a snapshot, and of the version of the old one), `src/db/primary_mutation.ts` (the delete of a row compares that version).
- `src/server/routes/analyses.ts`, `src/server/routes/anchors.ts`, `src/modules/anchor/backstop.ts`: the callers.
- `src/tui/commands.tsx`, `src/client/commands/anchors.ts`: the place of the history, its gaps, and the line of a slow delete.
- `src/lib/fs.ts`: the flush of a folder on a file system that has none, and one search for a free name, which the archive of a workspace uses too.
- It needs `signHeadClaim` of prov-kernel 0.16.0.
- Not in this change: `prov export` of a bundle, the key folders of a bundle (no `bind` exists before the CLI registers its key), the folder `log/` (no record of the operator exists before the `successor`), the facts that wait in Postgres (the change that connects the recorder empties them in the flush before the bundle), and the start of the log.
