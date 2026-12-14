# Design

## Context

- The tool adapter (`src/loop/tool-adapter.ts`) emits `tool-started` and `tool-finished` for each call. The turn stream writer (`src/loop/chat-stream.ts`) writes each frame to the durable stream, and the display recorder (`src/memory/conversation-display-recorder.ts`) observes the same frames. Thus the stream and the stored display have one source.
- In a durable turn each tool call is a DBOS step. A recovery replays a recorded step from its recorded envelope, thus a call event that the adapter does not emit changes no replay order. The loop writes the events of a refused or denied call from the body of the workflow, where each write takes a function id.
- A planner plan has a required title of 3 to 8 words (`src/schemas/plan-schemas.ts`). Only the ad hoc plan takes its title from the request (`adHocTitle` in `src/tools/execute-analysis.ts`).
- `cortex_analysis_threads` has no unique index on (analysis, user), and this change adds none.

## Goals / Non-Goals

**Goals:**

- No frame of `update_working_memory` in the stream or in the stored display.
- A short semantic title on each ad hoc run.
- A conversation prompt that does not repeat a card or report the plumbing.
- One conversation for each (analysis, user) from `resolveConversationThread`.

**Non-Goals:**

- A filter of frames that the store holds already. Old turns keep their frames.
- A change of the memory scopes, the thread mandates, the billing, the inbox run ids, or the session routes.
- A unique index on (analysis, user).
- A change of the planner prompt. The planner never writes to the user, and the description of its title field asks for 3 to 8 words that name the analysis.

## Decisions

- **A `quiet` flag on the tool definition, obeyed by the tool adapter.** The adapter skips its emits for a quiet tool. One flag covers the stream and the stored display, because both read the same events. A quiet tool must be inline, and it cannot ask an approval or be a script tool: a background call, an approval, and a script call each show the call by another path. The other option is a filter by tool name in the stream writer. That puts a tool name into the stream layer, and the display recorder needs the same filter again.
- **The events of a refused or denied quiet call stay.** The loop writes them from the body. A skipped body write changes the function ids of a workflow that a recovery replays. A refused memory call is rare.
- **A required `title` in the ad hoc input.** The model knows the task, thus it names the task. A title that harness code derives from the request is the defect. The cap is 80 characters, the same as a planner title. The detail of the call shows the title, not the request.
- **`resolveConversationThread` serializes with a transaction-level advisory lock on (analysis, user).** No unique index exists, thus a plain read-then-insert can make two threads under a race. The lock key is a hash of the two ids. The transaction reads the newest live conversation of the person, and it inserts one only when it finds none. A lock holds only for the transaction, thus no lock stays after a crash.
- **The prompt states the wanted behavior.** It names each internal id and each card one time, as the harness prompt rules ask.

## Risks / Trade-offs

- A model that omits the `title` gets a validation error, and it calls again. → The field description says what the title is.
- An advisory lock key is a hash, thus two different pairs can share a key. → They only wait for each other. The result stays correct.
- A host that showed memory writes as activity does not see them now. → That is the intent of the change.
