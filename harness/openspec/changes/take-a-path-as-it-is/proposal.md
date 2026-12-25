# Proposal

## Why

The name of a file can hold an accent as a letter and a mark, for example a name from a Mac. A person attached such a file, and the check refused the whole message.

## What Changes

- The check takes a path, a column, and an id in the Unicode form that they have. Each other refusal stays, and the refusal of a credential also reads the composed form.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `chat-turn`: the form of an identity field.

## Impact

- `ChatTurns.open`: a message with such a path starts its turn. No shape changes.
