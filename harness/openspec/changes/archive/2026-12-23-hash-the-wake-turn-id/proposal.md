## Why

The id of a wake turn is `notify-<item id>`, and the item id of a message is the message id of the host. The id of a sub-agent is `<turn id>-<call id>`. Both parts have free text, thus two different pairs can give one id: the item `m` with the call `b-c`, and the item `m-b` with the call `c`. DBOS then gives the second turn the workflow of the first one. The turn of the second thread waits with no end, because the sub-agent tells only its own turn that it ended. A stop also reaches the wrong workflow. A person or a host that picks a message id can also give a wake turn the id of a sub-agent.

## What Changes

- The id of a wake turn is `notify-` and a hash of the item id. Each id has one length, thus the pairs cannot meet.
- One function makes the id. The claim of a wake gives the item id beside the turn id, and no code reads the item id out of a turn id.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `thread-inbox`: the turn id holds no text of the item id.
- `chat-turn` and `thread-stream`: two scenarios no longer name the form `notify-<itemId>`.

## Impact

- `src/inbox/claim.ts` and the wake in `src/app/chat-turn-workflow.ts`.
- A host that builds the id of a wake turn from an item id must read it from the claim of the thread, or from the event `turn-started`. No migration.
