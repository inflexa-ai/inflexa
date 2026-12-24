# Proposal

## Why

A person sets a chart in the app, selects some genes, and asks the agent about them. The agent does not know what is open. It sees a file name at most, and it cannot give a changed chart back, because the app and the agent have no common description of a chart.

## What Changes

- A new contract, the view: what one tab of the app shows, as plain values. The app keeps it, a message carries it, and an agent can write it.
- A new reference `view` in a chat message, with the open tab, its second side, the names of the other tabs, and the screen.
- The agent reads the view as context after the message, apart from what the person attached.
- A reader ignores a reference of an unknown kind. **BREAKING** for a host that counts on the refusal.
- Before each model request, the harness withholds a view whose file the person cannot read.
- The dependencies of a chat turn need the read access of the workspace. **BREAKING** for a test that builds a turn from the test kit.

## Capabilities

### New Capabilities

- `workbench-view`: the description of what a tab shows, and its reference in a chat message.

### Modified Capabilities

- `chat-turn`: the kinds of a reference, an unknown kind, and the comparison of a second send.

## Impact

- `contracts/view.ts`, `contracts/turn-references.ts`, `app/turn-references.ts`, `app/open-view.ts`, the assembly, and `tools/display/draw-figure.ts`, which takes its chart types from the contract.
- Each host that gives references to a turn: the local server of the CLI validates with the schema of the harness, and a managed host calls the check of the harness. A new version of the harness is enough for both. The CLI change of the same name raises `API_VERSION`.
- The web clients: they keep the view as their state and send it.
- No migration, and no new package.
