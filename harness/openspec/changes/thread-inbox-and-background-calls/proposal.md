# Proposal

## Why

A chat turn locks its thread. A second message gets `turn_in_progress`. A tool call or a sub-agent that runs for some minutes, for example the planner, locks the user out of the chat. The user cannot add a fact, correct a direction, or ask a side question until the turn ends. The only way to learn that detached work ended is a poll (`inspect_run`), and nothing wakes the agent. Other harnesses (Claude Code, Claude Science, opencode) move a running tool call to the background when the user speaks. A notification wakes the agent when the work ends. A spike in `spike/background-tools` verified each mechanism of this change against DBOS and the AI SDK that the harness uses.

## What Changes

- Add the **thread inbox**: one durable, ordered table of items for each thread. A user message and a notification are both items. A running turn takes the new items at each step boundary. A thread is released only when its inbox is empty. A new item on a free thread claims the thread and starts a turn whose origin is the item, with no user message.
- A user message during a turn **steers the turn**. Before the first token of a model request, the request is canceled and sent again with the message. After the first token, the message waits for the step boundary. The turn answers the message in the same turn.
- A user message during tool calls **promotes the running calls to background calls**. Each call gets a permanent placeholder result. The work continues outside the step, and its end writes a notification item. A promoted sub-agent call continues as its child workflow and writes its own item.
- A background call has a **row, a lease, and a sweep**. When a process starts again, or when a lease expires, each call of that process becomes `interrupted`. One notification records it, and it does not wake the thread. The sweep reads only live rows.
- A **notification wakes the agent** when the item asks for it. A burst of items gives one wake turn. A cap limits the wake turns of a thread for each hour. Before a wake, the claim reads the credential of the thread. A thread with no credential starts no turn.
- The **data parts of a promoted call** go to a channel of the call, not to the stream of the turn. The kept parts persist, and the display puts them on the tool card of the call.
- **Stop ends the turn only.** Background calls continue, and a separate stop ends one call.
- The end of a call and its notification item land **in one transaction**.
- A **kind registry** renders each item kind to model text and to a display descriptor. The turn never branches on a kind.
- A tool can declare `inline: true`, and such a call never moves to the background. Each other tool is promotable with no declaration.
- **BREAKING** `ChatTurns.open` no longer gives `turn_in_progress`. A message to a busy thread lands in the inbox and gives `queued` with the turn that will take it.
- **BREAKING** A turn can hold more than one user message, and a turn can hold no user message. The turn boundary of the thread history becomes an explicit turn-start marker, not "a user row that is not synthetic".
- **BREAKING** The usage of a promoted child is not in the finish of its turn. The usage ledger of each call gives the thread total.
- **BREAKING** `credentialFor` takes the thread id, not only the turn id. A wake turn and a background call use a credential after their turn ended.

These parts come in later changes:

- the `resumable` class, for a call with a handle outside the process
- the `wait` tool and watchers
- agent instances with addresses and handles
- the run as a source with subscriptions
- the thread stream across turns
- each host change (Cortex, Himmel, the CLI TUI)

## Capabilities

### New Capabilities

- `thread-inbox`: the inbox of a thread. It covers the items and their kinds, the claim and the release of a thread, and the delivery of items at a step boundary. It also covers the wake turn and its origin, coalescing and the cap, the credential read before a wake, and the signal channel across processes.
- `background-calls`: a tool call that continues after its turn stopped waiting for it. It covers the promote, the placeholder, and the continuation outside the step. It also covers the call row with its lease, the sweep, the stop of a call, the channel of its parts, and its notification items.

### Modified Capabilities

- `chat-turn`: the open of a turn on a busy thread sends the message to the running turn. A turn stores a turn-start marker and can hold more than one user message, or none. The release of a thread is one transaction with the inbox read. A stop of a turn keeps its background calls. The credential of a turn comes by the thread.
- `harness-agent-loop`: a message that arrives before the first token cancels and retries the request. The loop takes the inbox at each step boundary and at the end of a series. A promoted call gets a placeholder result, not a not-run result. A promoted call leaves the call lock. A tool call reports the outcome `backgrounded`.
- `harness-thread-history`: a turn starts at a turn-start marker. `retractLastTurn` removes from the last marker. The display read groups by markers.
- `ai-sdk-message-storage`: the turn-start marker and the notification item are keys in the harness namespace. A notification is a synthetic message with an envelope.
- `chat-turn-stream`: the stream of a turn carries a `message-start` for each user message of the turn. The frames of a promoted call after the promote are not in the stream of the turn.
- `chat-frame-translation`: a user `message-start` closes the current assistant message and opens a new one. A tool call with the outcome `backgrounded` carries its call id.
- `work-pause`: a background call is a kind of work. The list shows it, and the stop uses its own path.
- `harness-tools`: a tool declares `inline: true` when a call of it never moves to the background.
- `sub-agent-workflows`: a promoted child gives its usage in its notification item, not to the total of the turn. A stop of the turn keeps a promoted child.

## Impact

- Code:
  - the new modules `src/inbox/` and `src/background/`
  - the turn: `src/app/chat-turn-workflow.ts`, `src/app/chat-turn.ts`, `src/app/turn-inbox.ts`, `src/app/in-process-turn.ts`, `src/app/work.ts`
  - the loop: `src/loop/run-loop.ts`, `src/loop/preempt.ts`, `src/loop/tool-adapter.ts`, `src/loop/sub-agent.ts`, `src/loop/turn-credentials.ts`, `src/loop/chat-stream.ts`, `src/loop/types.ts`
  - the memory: `src/memory/ai-sdk-message-storage.ts`, `src/memory/thread-history.ts`, `src/memory/conversation-view.ts`, and the display recorder, replay, and storage
  - the contracts: `src/contracts/chat-events.ts`, `src/contracts/chat-frame.ts`, `src/contracts/chat-parts.ts`, `src/contracts/message.ts`, `src/contracts/schemas/chat-events.ts`, `src/contracts/schemas/chat-parts.ts`
  - the runtime and the state: `src/runtime/assemble.ts`, `src/runtime/boot.ts`, the two migrations, `src/state/purge-analysis.ts`, `src/index.ts`, `src/testing.ts`
  - the tools: `src/tools/define-tool.ts`, and the `inline` flag on the tools that must not move to the background
- State: the tables of the inbox, the background calls, the call parts, and the signals. The `messages` rows get the turn-start marker. A migration of the stored turns is not part of this change: the display read treats a genuine user row with no marker as a turn start, as today.
- Embedders: `ChatTurns.open` gives `queued` for a busy thread. `credentialFor` gets the thread id. The CLI gives one fixed credential, thus it changes only its handling of `queued`. Cortex changes come in a later change.
- Specs that a later change removes or modifies: `conversation-run-awareness` ("Run completion remains pull-only") and `run-inspection` (the wait mode) stay as they are in this change.
- Reference: the spike code in the worktree `spike/background-tools`, `harness/src/spike/background/`, and the design notes in `design-notes.md` of this change.
