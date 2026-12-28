# Proposal

## Why

The recorder keeps each fact until the log of the host has it (inflexa#1106). A fact that the database refuses is a gap, and a fact that the database cannot take now waits. The recorder tells the two apart by the code and the severity of the error. The driver gives the severity in the language of the server. Thus on a server that translates its messages, a refused login or an ended session with the code 42501, 55000, 22023, or 25P04 counts as a refusal of the row, and the fact is lost with an error record.

Nothing calls the recorder yet. The repair comes before the first caller.

## What Changes

- An error of the login is a reason to wait, with each code and in each language.
- An error of a statement is a refusal only when the session still answers after it. The severity decides nothing.
- The end of a session in use does not stop the process of a host, also when the host gives a pool of its own that does not listen to its sessions. Before, only a pool of `createPool` was safe.
- A signer of a host that throws stops the signatures of its page, as one that gives an error does.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `provenance-recorder`: a caller also waits for a login that the server refuses and for a session that the server ends, whatever the language of the server is. A signer that throws gets no more requests than one that gives an error.
- `postgres-storage-backend`: the harness listens to each session of the pool that a host gives.

## Impact

- `src/provenance/recorder.ts`, `src/lib/storage.ts`, `src/runtime/boot.ts`, and their tests. The table does not change.
- The type of the pool of `bootHarness` also asks for `on`. A `pg.Pool` has it.
