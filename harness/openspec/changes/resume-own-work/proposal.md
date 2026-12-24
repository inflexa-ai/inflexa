## Why

`work.resume` compares the person only for a run. The resume of a turn puts the credential and the identity of the session on the thread. A thread belongs to one person, and the open of a turn already refuses every other person. The resume must hold to the same rule.

## What Changes

- **BREAKING**: `work.resume` gives `refused` when the session is not of the person who started the work, for each kind of work. Before, another person of the analysis could resume a paused turn or a paused call.
- One reason serves each kind: "only the person who started the work resumes it".

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `work-pause`: the resume checks the person for each kind of work.

## Impact

- `src/app/work.ts`. No migration and no new field: each row of a pause already holds the user id.
- The type of the result does not change. A host already maps `refused`.
