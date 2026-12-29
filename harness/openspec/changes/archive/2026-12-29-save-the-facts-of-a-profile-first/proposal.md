## Why

A profile lists the files, groups them, and reads their headers in about a second, and then a model writes for up to minutes. It saves nothing before the model ends. Thus a person with a new drive sees only file names, and a failed model leaves nothing. A search has the columns and the groups of a file only after the model. A drive that did not change costs a model call again some days after each failure, and one organization can take each place of the profiles.

## What Changes

- A profile saves the facts of its files before it asks a model, as `refreshIndexRootFacts` does, through the same code. A search finds the columns and the groups at once.
- A save of the facts deletes no words. A described group that matches no file now stays a hint for the next attempt, also after a failed one.
- **BREAKING** `refreshIndexRootFacts` never makes the row of an index root. It gives `absent` when there is none. The embedder makes the row with `ensureIndexRootRow`.
- A refresh and an attempt over unchanged files whose facts are saved end after the listing.
- An attempt with no change starts no model, also after a failed attempt. The waits of 1 to 7 days go. Words that start to wait for a rewrite count as a change one time.
- **BREAKING** `profileConcurrency` counts the profiles on one server, and no longer in all replicas. On each server, one organization has at most one profile at a time.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `index-root-data-profile`: the facts come first, the row belongs to the embedder, no attempt without a change, and the limits for each server.
- `project-file-index`: a group with no words is open with the file of its header.

## Impact

- Harness: `tasks/data-profile.ts`, `tasks/index-root-facts.ts`, `tasks/index-root-profile.ts`, `state/index-root-profiles.ts`, `state/file-notes.ts`, `execution/run-launcher.ts`.
- CLI: `source_queue.ts` makes the row before it refreshes the facts. It has one organization, thus one profile at a time.
- A host that calls `refreshIndexRootFacts` handles the kind `absent`.
