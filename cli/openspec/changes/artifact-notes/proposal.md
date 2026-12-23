# Proposal

## Why

A client lists the results of a run by their file names, and a file name says little about a figure or a table. The agent that made a file wrote a note about it. The list of the artifacts does not give the note, thus a client cannot show it.

## What Changes

- Each row of `GET {A}/artifacts` gets the field `note`: the words of the agent about that one file (the title of the note, else its description), or `null`.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `local-server`: the rows of the artifact list.

## Impact

- `src/api/artifacts.ts` and `src/server/routes/artifacts.ts`. The read of the notes is `queryFileNotes` of the harness.
- The field is additive, thus `API_VERSION` stays.
