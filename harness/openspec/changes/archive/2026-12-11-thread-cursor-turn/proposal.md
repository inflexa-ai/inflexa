# Proposal

## Why

The stream of a thread gives the turns of that thread. The spec does not say which turn a cursor can name, or what a read gives for a cursor that it cannot use. This change adds the two rules.

## What Changes

- `ChatTurns.readThread` follows the turn of a cursor, or the claimed turn, only when the turn is of the thread. The record of the turn or the input of its workflow shows it.
- A cursor that names any other turn gives nothing of that turn. The read starts before the first turn of the thread, and it keeps the item, call, and part positions of the cursor.
- A text whose turn id holds a NUL character is no cursor, because the database takes no such text.
- The shape of the cursor and the signature of `readThread` do not change.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `thread-stream`: a new requirement on the turn that a cursor names and on the claimed turn that a read takes, and the limits that it gives to the requirements on a read.

## Impact

- `harness/src/app/thread-stream.ts` and its tests.
- No change of a host, of the schema, or of a dependency.
