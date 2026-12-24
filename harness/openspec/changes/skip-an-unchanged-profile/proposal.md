# Proposal

## Why

A host asks for the profile of each drive one time a day. Such a day costs money also when no file changed: a profile with notes embeds each note again, a completed profile with no note runs the model, and a failed profile runs the model again. Only the harness lists the files, thus only the harness can decide that nothing changed.

## What Changes

- An attempt that finds the files of the last successful attempt ends at once. It calls no model and embeds nothing, and the result and the notes stay.
- An attempt that finds the files of the last failed attempt waits: 1, 2, 4, and then 7 days between two attempts. A changed file ends the wait.
- A refused credential and a stop of the billing start no wait. An outage starts no wait when no model call of the attempt finished.
- Only a note whose text changed, or whose embedding failed, goes to the embedding provider. A failed one is embedded again after the wait, with no model call.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `index-root-data-profile`: the harness decides if a trigger starts work.
- `project-file-index`: a folder that no metadata proves as a dataset has a group note, because a note on an absent item can never land.

## Impact

- Harness: `tasks/data-profile.ts`, `tasks/index-root-profile.ts`, `tasks/profile-notes.ts`, `notes/embed-notes.ts`, `state/index-root-profiles.ts`, `state/file-notes.ts`, and one migration (`20261224160000`).
- Hosts: no change of a type. A host can trigger each drive each day, and it holds no count.
- CLI: no change. It triggers a source only after a change of its files.
