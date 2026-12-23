# Proposal

## Why

A list of files shows a file name such as `volcano_basaloid_vs_scc.png`, or a whole sentence from the note. A person looks for "Volcano, basaloid vs SCC". The contract has a field for such a title, and a host shows it already, but no agent writes one and no table holds one.

## What Changes

- An agent gives a short title to each file and each dataset that it describes, in the same call as the note. No new model call.
- A group gets no title, because it has a name.
- The store keeps the title, and the read of the notes of a list of files gives it.
- A note from before this release has no title. Nothing fills it later.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `file-notes`: the note of a file or a dataset has a title.
- `project-file-index`: the title is in the embedded text, and the read of the notes gives it.

## Impact

- Harness: `schemas/file-notes.ts`, `notes/note-targets.ts`, `notes/embed-notes.ts` and its callers, `state/file-notes.ts`, the words for the profiler and for the step, and one migration (`20261224140000`).
- CLI: no change. The artifact list shows the title, else the description.
- Hosts: no change of a type, because `FileNote.title` is there. The value is present now.
- The search of the readable files gets its own title in another change, which reads this column. This migration must land before that one.
