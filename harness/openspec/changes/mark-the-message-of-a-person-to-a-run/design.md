## Context

A message of a person is a `user.message` item in the inbox of the chat. A turn of the chat takes it, thus the row names the turn (`taken_by_turn`). The agent of the chat calls `send_to_agent`, and `callInstance` puts an `agent.message` item into the inbox of the run agent, inside the durable step `agent.send`.

## Decisions

1. **The mark is in the item, not in a table.** `person: { messageId, userId, at }` in the payload of the `agent.message`. The item already has the lifetime of the run thread, and the purge already removes it.
2. **The source is the last `user.message` that the turn took.** The chat turn can take more than one message, and nothing says which one caused the send. The last one is the nearest. The read runs inside the step `agent.send`, thus a replay gives the recorded send and no second read.
3. **No message, no mark.** A turn that only a notification started gives no mark, also when an earlier message of the person is the reason of the send. A mark says "a person sent a message", thus a doubt gives none. A call outside a workflow has no turn id, and it gives none too.
4. **`userId` is the person of the session of the call.** A chat belongs to one person, and the open of a turn refuses another one. `at` is the time at which the message came into the inbox of the chat.
5. **One mark for each message.** Two sends for one message give one mark: the page shows a chip for the message, not for each send.
6. **The renders do not change.** The render of `agent.message` gives the sender and the text of the agent, thus the mark is in no prompt and in no display.

## Risks

- **The mark does not prove that the message was for the run.** The person can write about another thing in the turn that sends. The page claims only that the person sent a message, and not that it changed the run.
- **The read gives the newest 500 messages.** The body of a route carries the list, thus it must have a limit. A page shows a chip for each message, and no person looks for the chip before the last 500. The answer has no flag for the older ones.
- **The read looks at each item of the run thread.** The index `(thread_id, updated_seq)` serves it. Measured: 2.2 ms for a run thread of 5,000 items with 2,000 marks, beside 199 other run threads. Thus the change adds no index.
