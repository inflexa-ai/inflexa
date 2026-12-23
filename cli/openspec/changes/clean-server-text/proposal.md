# Proposal

## Why

The terminal library draws a control character as it is. A text of a model, the name of a file, or a line of a log can hold an escape sequence, and the sequence then gets to the terminal of the person: it can change the title of the window, write the clipboard, or move the cursor. The client cleans the state of the server and the text of an error, and no other answer.

## What Changes

- The client removes the control characters and the bidi control characters from each text of an answer and of a stream frame of the local server, one time, where it parses the JSON. Line breaks and tabs stay.
- Each screen and each command gets clean text with no code of its own.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `local-server`: a client cleans each answer of the server.

## Impact

- `src/client/api.ts` and `src/lib/env.ts`. No change of the server, of the API, or of what the server stores.
- The browser app does not use this client.
