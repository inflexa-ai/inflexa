# Proposal

## Why

The app adds what the person has open to each message, thus the agent can read it. The view holds names and values of a file, and a thread can have more readers than the person who sent the message. The harness decides the file of a view again before each model request. This change makes that decision cover each text of the view, and it keeps the view away from each reader of the thread.

## What Changes

- No frame of a turn and no transcript holds the view of a message. The references that a person attached stay.
- **BREAKING** (not released): the view has no names of the other tabs.
- The notes in `cut` are a closed list, with or without a count. The host replaces any other text with a note of the list.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `workbench-view`: the content of the reference `view`, the notes in `cut`, and who gets the view.
- `chat-turn`: the references of a frame and of a stored message are the attached ones.

## Impact

- `contracts/turn-references`: `ViewTurnReference` has no `others`. New: `AttachedReference`, `AttachedReferencesSchema`, `attachedOf`.
- `ChatMessage.references` and the `references` of `message-start` have the type `AttachedReference[]`.
- An app that sends `others` must stop, because the contract refuses a member that it does not know.
