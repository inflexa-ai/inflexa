# Proposal

## Why

The app now sends the open view with each message, and an app can be newer than its server. The server refuses the whole message for a reference of a kind that it does not know. Then a person cannot send any message.

## What Changes

- `POST {T}/chat` takes the reference `view` of the harness contract.
- The route ignores a reference of an unknown kind, and a view never refuses the message. **BREAKING** for a client that counts on the 400.
- `API_VERSION` is 16.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `local-server`: the references of a message.

## Impact

- The route takes the schema of the harness, thus it needs no code of its own. The harness change `view-of-the-workbench` holds the contract and the design.
