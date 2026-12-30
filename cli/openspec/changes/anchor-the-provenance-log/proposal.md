# Proposal

## Why

The provenance log in `agent.db` proves its own entries, and it cannot prove that it is the newest copy. A person or a backup tool can put an old `agent.db` back. The log then starts again from an earlier size, and its next checkpoint signs a second tree with the name of the first one (inflexa#1108). A verifier calls that a fork, and no later act can repair it.

## What Changes

- One text file for each log keeps the newest signed checkpoint of that log. It is in the config folder, beside the signing key, thus a restore of the data folder does not take it back.
- An append compares the log with this checkpoint before it signs. A log that does not contain that checkpoint signs nothing: the append gives `retry`, and the entries wait in the recorder.
- After the flush of an append to the disk, the file gets the newest checkpoint.
- A function tells what the anchor says about the log: `pass`, `not checked` with the reason `UNANCHORED`, or `conflict`. The append and a later verification use the same answer.

Nothing calls the store. The provenance of today keeps its work, and no person sees a change.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `prov-log`: the anchor, the check before each signature, and the answer for a verification.

## Impact

- `src/modules/prov/log_store.ts`: the check before the signature, the move after the flush, and the answer for a verification.
- `src/db/primary_query.ts`: the read of the checkpoint of one size.
- `src/lib/env.ts`: the folder of the files.
- Not in this change: a new log after a rollback (a `successor` record), and a message for the person. Both come before the recorder is connected.
