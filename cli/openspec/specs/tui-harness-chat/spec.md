# tui-harness-chat Specification

## Purpose
The TUI's harness chat lifecycle — the product conversation surface (plain `inflexa`), a client of the local server that drives the harness conversation agent at managed parity. Covers the gate on open that waits for the runtime of the server (state machine, animation, failure surface, quit semantics), the frame contract of the chat stream (harness `contracts/` vocabulary, sub-agent depth filter), the session↔thread binding, turn abort semantics (the double-press interrupt affordance and the pre-output retract-and-edit), turn-failure observability (readable banner, logged structured cause, details view), and the data-profile lifecycle at managed parity (the server keeps the profile at parity with the input set, clear-on-empty, and the manual re-profile surfaces). Lives across `src/tui/hooks/{boot,conversation,profile_parity}.ts`, `src/tui/app.launch.tsx`, `src/tui/app.tsx`, and, in the server, the shared engines `src/modules/harness/{turn,profile_trigger}.ts`.

## Requirements

### Requirement: Opening an analysis chat waits for the runtime of the local server behind a gate

Opening an analysis chat in the TUI MUST NOT boot a harness runtime in the TUI process. The local server owns the runtime and its prerequisites: the model connection gate, the container and proxy gate, and the harness config gate. It boots them at its own start, with no interactive prompt. Before the alternate screen, the launcher MUST resolve its target through the server. The read of the analysis takes its instance lock in the server. Thus an analysis that a different process holds MUST stop the launch with a plain line before the screen is taken.

After `render()`, the TUI MUST read the boot phase of the server (`GET /api/v1/server`) each 500 ms. It writes the phase into a boot-state store (`booting → ready | setup | failed`), until the phase is `ready`, `failed`, or `setup_required` with no Postgres job that runs. While the phase is not `ready`, the chat input MUST be gated: a submit does nothing, and the input affordance and the status bar show the gate. A boot animation MUST render (a spinner and the elapsed time, in the design gallery). The surfaces of the session MUST show a placeholder or stay disabled, because the server reads the thread metadata from Postgres. These are the session line of the sidebar and the session-switch command.

When the store reaches `ready`, the TUI MUST resolve the conversation thread of the open analysis. It is the newest live thread of the `conversation` type that the server lists for the analysis. Otherwise it is a new thread id (`randomUUIDv7()`), whose row the first turn makes. The listing orders by last activity, thus without the type filter a new report child would be the thread of the next launch.

A failed boot, and a server that does not answer, MUST render one actionable message, never a hang or a dead screen: the boot error that the server gives, or the instruction of the client error. The failed state is not terminal. At each settle at `failed`, the TUI MUST offer one recovery in a confirm dialog:

- `sign_in`, for the boot reason `sign_in_required`: the TUI suspends its renderer and runs `inflexa up` in its terminal. A Ctrl+C there ends only the sign-in. A failed run waits for Enter before the renderer comes back. `inflexa up` asks the server to boot again, and the TUI follows that boot.
- `boot_again`, for each other boot error: the TUI sends `POST /api/v1/server/boot` and follows the boot. A refused request settles at `failed` with no recovery.
- `start_server`, for a server that does not answer: the TUI starts a server through the spawn path of an instance command. It shows `booting` while the start runs, and then it follows the boot. A failed start offers the start again with its reason.
- `restart_server`, for a server that stopped answering while the store was `ready` or in its setup state, and whose discovery file stayed: the trace of a crash. The message names the address, says that the server probably crashed, and names the log of the server. The start is the same as for `start_server`.

A server in the phase `setup_required` MUST NOT show a failed boot. The boot store MUST settle at its own setup state with the missing steps, and the poll MUST treat it as settled: a tick follows the boot again only when the server is in a different phase. The TUI MUST offer the first missing step of the server, through the setup routes:

- `engine`: a select dialog of the engines of `GET /api/v1/setup`, with the state of each. A choice sends `PUT /api/v1/setup/engine`. A refusal shows its message and offers the step again.
- `postgres`: a confirm dialog for the default database settings. The confirm sends `POST /api/v1/setup/postgres` with no field. While the job runs, the boot animation renders, and the header shows the step of the job. A failed job offers the step again with its message.
- `connection`: the `sign_in` recovery.
- `models`: the model picker for the first agent with no saved choice, with the rows of `agent-model-selection`. A save sends `PUT /api/v1/agents/:role`, and the TUI then offers the next agent with no choice. The server starts the boot after the last choice, thus the TUI MUST send no boot request.
- `embedding`: a confirm dialog for the built-in local model. The confirm sends `PATCH /api/v1/settings` with the mode `local` and the path of the built-in model.

After each step the TUI follows the boot of the server. The header MUST show `setup needed` in the phase `setup_required`. A command that needs the runtime in the setup state MUST offer the first missing step again, because "not now" closed the offer and the phase did not change. While a Postgres job runs, it MUST offer nothing and say that the database setup runs.

The confirm button of the two start dialogs MUST read `start server`. Enter MUST answer "not now" in the `start_server` dialog, and the TUI MUST NOT start a server with no answer of the person. The person possibly stopped the server on purpose. Enter MUST press `start server` in the `restart_server` dialog, because a crash is no deliberate stop. A server that refuses the read gets no recovery, because a start cannot change a refusal. The header MUST show `server not running` for the `start_server` recovery, `server stopped` for the `restart_server` recovery, and `boot failed` for each other failure.

At each tick of the poll, the TUI MUST probe the server and keep the boot store true to it:

- No answer while the store is `ready` or in its setup state: the store settles at `failed` one time. The recovery is `restart_server` when the discovery file names the server that does not answer, and `start_server` when no discovery file names a server.
- An answer while the store shows no server, or a boot failure that the server no longer has: the store follows that boot again.
- An answer of a different server, with a new start time, while the store is `ready`: the store follows that boot again. Thus the header, the sidebar, and the transcript read again at its `ready` edge.
- A server of a different API version: the store settles at `failed` with the message of the mismatch, one time, and it follows nothing.

When the store reaches `ready` by a different path, a recovery dialog that is still on top MUST close. A banner that a state of the server raised MUST clear at each `ready` edge, with the retained failure and the error status. Such a state is a server that does not answer, a drain, no runtime, or a broken turn stream. A failure of the model MUST stay.

Ctrl+C at each boot stage MUST quit the TUI through the graceful shutdown path, with the terminal restored. The quit stops nothing in the server: the server keeps its runtime for its other clients. No passive flow boots a runtime in its own process.

#### Scenario: Input is gated until the runtime is ready

- **WHEN** the TUI opens an analysis chat and the server reports the `starting` phase
- **THEN** submitting a message does nothing, the UI shows the boot state, and the first submit after `ready` starts a turn

#### Scenario: Thread resolves at the ready edge

- **WHEN** the boot store reaches `ready` for an analysis with prior live threads
- **THEN** the most-recently-active thread is resolved into the workspace scope and its transcript loads

#### Scenario: The launch never opens a report child

- **WHEN** the boot store reaches `ready` and the most-recently-active thread of the analysis is a report child
- **THEN** the launch resolves the most-recent conversation instead, and the report child opens through the report surfaces alone

#### Scenario: No threads yet means an empty chat, no row

- **WHEN** the boot store reaches `ready` for an analysis with no live threads
- **THEN** a fresh thread id is minted, the chat renders empty, and no thread row exists until the first message's turn creates it

#### Scenario: A server that crashed while the chat was open

- **GIVEN** a chat whose boot store is `ready`
- **WHEN** the server process dies and leaves its discovery file
- **THEN** the header shows `server stopped`, and the dialog says that the server probably crashed and names its log
- **AND** Enter starts the server, and the chat follows its boot

#### Scenario: Boot failure is actionable, not fatal to the terminal

- **WHEN** the server reports a failed boot, for example Postgres down or a model that does not resolve
- **THEN** the TUI shows that actionable message and offers to boot the server again
- **AND** the user can quit cleanly with the terminal restored

#### Scenario: A sign-in from the chat

- **GIVEN** a server whose boot failed with the reason `sign_in_required`
- **WHEN** the person accepts the sign-in in the dialog
- **THEN** `inflexa up` runs in the terminal of the TUI, the server boots again, and the chat reaches `ready`

#### Scenario: A stopped server is offered a start

- **GIVEN** a TUI that is `ready`
- **WHEN** the person stops the server from a different terminal
- **THEN** at its next tick the header shows `server not running`, and a dialog offers the start with "not now" as the default

#### Scenario: A new server is followed back to ready

- **GIVEN** a TUI that shows `server not running`
- **WHEN** a command of a different terminal starts a server
- **THEN** the TUI follows the boot of that server to `ready`, closes the open dialog, and clears a banner that the stopped server raised

#### Scenario: Quit during boot restores the terminal

- **WHEN** the user quits while the server is still booting
- **THEN** the TUI exits through the graceful shutdown path with the terminal restored, and the server continues its boot

#### Scenario: A locked analysis stops the launch before the screen

- **WHEN** the launcher opens an analysis that a different live process holds
- **THEN** the launch prints the conflict and exits before the alternate screen is taken

#### Scenario: A fresh machine sets up from the chat

- **GIVEN** a server in `setup_required` with `engine`, `postgres`, `connection`, and `models` missing
- **WHEN** the person opens a chat, selects Docker, confirms the default database, signs in, and selects a model for each agent
- **THEN** the TUI sends `PUT /api/v1/setup/engine`, then `POST /api/v1/setup/postgres`, then runs `inflexa up`, then sends `PUT /api/v1/agents/:role` for each agent
- **AND** the chat reaches `ready`, and no dialog said that the boot failed

#### Scenario: An engine that does not answer

- **GIVEN** a server in `setup_required` with `engine` missing
- **WHEN** the person selects an engine that does not answer
- **THEN** the TUI shows the message of the engine and offers the engine step again

#### Scenario: The setup dialog stays across the ticks

- **GIVEN** a TUI that offers the engine step of a server in `setup_required`
- **WHEN** the poll ticks and the server is still in `setup_required`
- **THEN** the dialog stays open, and the TUI follows no new boot

#### Scenario: The models step asks for each agent

- **GIVEN** a server in `setup_required` with only `models` missing, and no saved choice
- **WHEN** the person selects `Auto` for the chat agent, and then a listed model for the sandbox agent
- **THEN** the server saves the two choices, and the TUI follows the boot

### Requirement: The TUI chat drives the shared turn engine over harness contracts

A submitted message MUST go to the local server as `POST {T}/chat` with a message id that the TUI makes and the text. The stream of the thread gives the turn that the message opens. The abort chord keeps its order: dialog-dismiss, then abort-turn, then quit.

The abort of the live turn MUST go to the server as `POST {T}/turns/:turnId/abort`, one time for each turn.

At `turn-ended`, the TUI MUST read the summary of the turn (`GET {T}/turns/:turnId?wait=end`), and the summary decides the outcome. When the server holds no summary, for example for a wake turn, the outcome of the stream decides it. The usage of a `finish` frame and the message of an `error` frame complete that outcome.

The server runs the turn through the shared turn engine, which calls the chat turn of the harness with these values:

- the thread-agent resolver of the runtime handle, never a pre-selected agent
- the streaming provider wrapper
- the message id of the client and the signal of the turn
- the usage recorder of the runtime and the approval binding of the turn
- the author and the start time of the turn

The engine passes no cache policy and no conversation budget. Thus the root conversation loop uses the 1-hour default and the budget of 150,000 tokens of the harness. The harness stores the opening of the turn, each round when it completes, and the outcome. Neither the server nor the TUI appends a row itself.

A type that the harness refuses (`unregistered_thread_type`) MUST end the turn before it opens, and the harness stores nothing. The server refuses the request with a message that names the thread type. The TUI MUST render it through the failed-turn notice path.

A turn that the user interrupts keeps its stored rounds. The harness then adds the note of the interruption, which the model reads in the next turn and the transcript does not show, and it closes the turn as `aborted`. A turn whose run throws also keeps its stored rounds. The harness then adds the failure note, and it closes the turn as `failed`.

The frame reducer of the TUI MUST consume the harness `contracts/` vocabulary directly, never the event shapes of the cli bus:

- The server translates each event with `toChatFrame` of the harness. The TUI applies each frame of the top-level agent with `applyChatFrame` of the harness. Thus the assistant message of the turn holds the harness parts that a reload of the turn gives.
- A text delta changes only the streaming signal. The text part in the store takes the text when a later part arrives, or when the turn completes.
- `tool-started` and `tool-finished` become one tool-call part. The part carries the call detail of the harness and the outcome of the call: `ok`, `error`, or `denied`. The reducer MUST treat the detail as opaque display text, and it MUST NOT parse it.
- `data-compaction` becomes one compaction part of the turn. A later emission with the same id replaces that part in place.
- Each other data part stays in the message as the harness gives it. The renderer shows a part with no renderer as a tagged mention, thus the reducer hides no part.
- A user `message-start` and a notification `message-start` end the assistant message before them. A message of this client with the same id moves to that place. A message of a different client or of the inbox lands there. An assistant `message-start` names the next assistant message.
- The server also sends the frames of a sub-agent. A sub-agent frame, whose call path is deeper than the top-level agent, becomes the activity line of the running tool call. It never becomes a part.

Each frame that the reducer applies is a fresh object that the client parsed from the stream, thus the Solid store shares no reference with the agent loop. The agent session MUST carry the thread id in its scope, thus a run that the chat starts stamps `cortex_runs.thread_id`. The harness stamps the provenance of the agent that the thread resolves to, with a `callPath` of length 1.

The summary of the turn MUST also carry the usage rollup of the turn when the run reported one. The rollup is the record of the harness for each quantity, carried whole and not reduced to one number. It covers the root loop of the turn and each sub-agent loop. The rollup MUST be absent, never zero, when no call reported usage.

A turn that returns, the ordinary interrupt included, MUST carry what it spent before it ended. A turn whose run throws produced no finish, thus its outcome MUST carry no rollup. The ledger still holds those tokens, because the loop gives each call to the usage recorder when the call completes.

#### Scenario: A plan is drafted, approved conversationally, and executed from the TUI

- **WHEN** the user asks for a plan, the agent shows it, and the next message of the user approves it
- **THEN** the transcript shows the plan card, and then the run card of a real run whose `thread_id` is the thread id of the chat

#### Scenario: Abort ends the turn, not the app

- **WHEN** the user pushes the abort chord during a streaming turn
- **THEN** the TUI sends the abort of the turn to the server, and the thread keeps the opening, each completed round, and the streamed partial
- **AND** the UI goes idle, and the app stays open

#### Scenario: The summary decides the outcome

- **WHEN** the stream of the thread gives `turn-ended`
- **THEN** the TUI reads the summary of the turn, and it settles the turn on the status that the summary gives

#### Scenario: A failed turn keeps its rounds

- **GIVEN** a turn whose provider fails with HTTP 401 after two rounds
- **WHEN** the turn ends and the transcript loads again
- **THEN** the transcript shows the two rounds and the failure note, and the TUI showed the failure banner

#### Scenario: Sub-agent traffic stays out of the transcript

- **WHEN** an inner agent, for example the planner or the literature reviewer, emits deltas or tool events during a turn
- **THEN** none of them renders as a part of the turn, and only the activity line of the running tool call shows them

#### Scenario: A described call carries its detail onto the live part

- **WHEN** the loop emits `tool-started` for a tool that declares a call description
- **THEN** the live tool-call part carries that detail as a copied string, and the chip renders it

#### Scenario: A refused approval reaches the store as denied

- **WHEN** the loop emits `tool-finished` with the `denied` outcome
- **THEN** the outcome of the live tool-call part is `denied`, not `error`

#### Scenario: The turn's rollup includes what its sub-agents spent

- **WHEN** a turn sends a sub-agent loop that makes its own LLM calls
- **THEN** the rollup of the outcome covers the calls of both loops, and it is more than the top-level loop alone reported

#### Scenario: An interrupted turn still reports what it spent

- **WHEN** the user aborts a turn after some completed calls
- **THEN** the outcome carries the rollup of those calls, not an absent rollup

#### Scenario: A turn that reported no usage carries no rollup

- **GIVEN** a provider that reports no usage
- **WHEN** the turn completes
- **THEN** the rollup of the outcome is absent, not zero

#### Scenario: A compaction shows its progress in the turn

- **GIVEN** a turn whose root loop compacts before its second request
- **WHEN** the harness emits the `data-compaction` part with `running`, and then with `done` under the same id
- **THEN** the turn shows one compaction part, first as `Summarizing earlier conversation…` and then as the divider
- **AND** the turn shows no tagged mention of the part

#### Scenario: An unregistered thread type surfaces as a rendered refusal

- **WHEN** a turn runs on a thread whose type has no registered agent in this build
- **THEN** the server refuses the turn before it opens, the thread gets no row, and the TUI renders the failed-turn notice with the thread type

### Requirement: Interrupt is a discoverable, quiet affordance

The chat SHALL offer a dedicated interrupt key: the remappable `app.interrupt` binding (default `esc`),
fired by a **double press while a turn is busy, with the chat as the main focus in NORMAL mode**. The
first press SHALL arm the interrupt for a 5-second window; the second press within the window SHALL
fire the turn's existing abort signal. Esc presses claimed by another owner — a stacked dialog, an
active text selection, or the composer's INSERT→NORMAL switch — SHALL NOT count toward the interrupt.
When idle, or when the window expires unfired, esc SHALL behave exactly as before. The ctrl+c
three-way chord and `/quit`-while-busy SHALL be unchanged.

An interrupted turn SHALL end quietly: whatever streamed stays on screen, the chat returns to idle,
and no error banner, toast, or turn-failure surface appears — interruption is a user action, not a
failure. When the interrupted turn streamed output, its assistant message SHALL carry a muted
"interrupted" marker; when it produced nothing, no empty assistant message SHALL remain and no marker
SHALL render. The marker SHALL be durable: the persisted partial carries the harness interruption
marker, a transcript reload derives the same muted marker from the converted message's `interrupted`
field, and the reloaded transcript SHALL render what the live view showed — partial text with the
marker, or no assistant bubble for a no-output abort (which persists no assistant row).

#### Scenario: Double esc interrupts a streaming turn

- **WHEN** a turn is streaming, the chat is the main focus in NORMAL mode, and the user presses esc twice within the window
- **THEN** the turn aborts, the streamed text stays on screen with the muted interrupted marker, the chat returns to idle, and no error surface appears

#### Scenario: The interrupted reply survives a restart

- **WHEN** a turn is interrupted mid-stream and the app is later restarted (or the session reloaded)
- **THEN** the transcript shows the partial reply with the muted interrupted marker, and the next turn's model context contains the partial — a follow-up like "continue" can pick up where the cut landed

#### Scenario: The composer's esc switches modes without arming

- **WHEN** a turn is streaming with the composer focused and the user presses esc once
- **THEN** focus moves to the scroll pane exactly as before, and the interrupt is not armed

#### Scenario: The armed window expires

- **WHEN** the user presses esc once in NORMAL mode during a turn and lets the 5-second window lapse before pressing again
- **THEN** no interrupt fires and the next esc press behaves as a fresh first press

#### Scenario: Interrupting a turn that produced nothing leaves no shell

- **WHEN** a turn is interrupted before any text delta or part arrived
- **THEN** no empty assistant message and no marker render; the user message remains in the transcript — live and after reload alike

#### Scenario: Esc while idle is unchanged

- **WHEN** no turn is in flight and the user presses esc anywhere in the chat
- **THEN** esc behaves exactly as it did before this requirement

### Requirement: A message that waits in the inbox can be retracted for editing

The TUI MUST let the user retract the newest message of this client while it waits in the inbox. Then its delivery state is `queued`. The retract MUST send `DELETE {T}/inbox/:messageId`. When the answer is `withdrawn`, the TUI MUST remove the message from the transcript. It MUST put the text in the composer, with the cursor at the end. It MUST NOT put the text in a composer that holds text.

A message that a turn took is context of that turn, thus it MUST NOT come back. When the answer is `not_new`, the message MUST stay, with a notice. A failed request MUST keep the message, with an error notice. The retract affordance MUST be inert while no message waits, and while a retract is in flight.

#### Scenario: Retract-and-edit round-trips

- **GIVEN** a message of this client that waits in the inbox of the turn that runs
- **WHEN** the user retracts it
- **THEN** the transcript does not show it, the composer holds its text, and no turn reads it

#### Scenario: A turn took the message first

- **WHEN** the turn takes the message before the withdraw lands
- **THEN** the message stays in the transcript, and a notice says that the turn took it

#### Scenario: Typing before a retract survives it

- **WHEN** the composer holds text when the withdraw lands
- **THEN** the text stays, and the message text is not put over it

### Requirement: Turn failures are observable

A failed turn MUST never be a dead end. The harness gives the failure of a turn as a scrubbed text and a machine code, for example `provider`. The harness MUST log the whole cause at error level in the log of the server, the one place where the whole value survives. The server MUST make the failure of a turn from that code and that text. The summary of the turn MUST give one message with the remedy that the server knows. It MUST give the text of the failure as a detail line. An append fault MUST be logged at warn.

The TUI MUST show the message in the failure banner, and it MUST keep the detail lines of the last turn failure. The TUI MUST give a details view on a leader key, with the standard results dialog. Which-key MUST name the key, and the banner MUST show a label from the live binding. The kept failure MUST clear when a new turn starts. A refusal before the turn opens and a broken stream carry no detail lines, thus the TUI MUST keep one line that states the reason.

#### Scenario: A structured cause renders readably everywhere

- **WHEN** a turn fails with a discriminated error object, for example a harness `ProviderError`
- **THEN** the banner shows the scrubbed text of the failure, never `[object Object]`, and the log of the server holds the complete structured cause

#### Scenario: The details view shows the whole failure

- **WHEN** the user pushes the error-details leader key after a failed turn
- **THEN** a dialog shows the detail lines of the failure

#### Scenario: A new turn clears the retained failure

- **WHEN** the user sends a new message after a failure
- **THEN** the banner and the kept failure reset, and the details view reports no recent turn error

#### Scenario: A refusal still explains itself

- **WHEN** the server refuses a turn because its thread is gone, and the user opens the details view
- **THEN** the dialog shows the line that states the reason, not an empty view

### Requirement: The stream of the thread is the one writer of the live state

The TUI MUST read one stream of the open thread (`GET {T}/stream`), from the mount of its transcript until a session swap. The stream is the one writer of the live turn. `turn-started` MUST open the turn and set the status to busy. The assistant message of a turn that a notification started MUST name that origin in its header. Each `frame` MUST go to the frame reducer. `turn-ended` MUST close the turn. `item` MUST set the delivery state of a message of this client. `background-item` MUST update the background calls of the thread and the tool block of the call.

When the stream breaks, the TUI MUST open it again with the cursor of the last event as `Last-Event-ID`. It MUST wait 1 s, 2 s, 4 s, and then at most 10 s between the opens. Thus no event applies two times. A turn that is in flight at the open of the thread MUST rebuild its assistant messages from its frames: an assistant `message-start` for a message that the transcript mounted empties that message first.

A transcript load (`loadMessages`) MUST claim a monotonic token at entry, and it MUST make sure of the token after each `await`. A newer load wins, and `resetHotState` claims the token too. Thus a load for a session that the user left can never fill the cleared store again. The stream of the thread MUST open after its load, from the cursor of the newest page, thus it gives what came after the page. A failed load MUST open the stream with no cursor, and a load that a newer one superseded MUST open no stream.

The replay of the transcript (the harness `storedMessagesToChat`, which the local server runs on the rows of the thread) MUST be synchronous. It resolves no workspace root, builds no card or detail resolver, issues no query, and has no failure mode of its own. A row carrying no stored projection MUST contribute nothing, rather than being reconstructed from the model transcript.

#### Scenario: A wake turn renders with no send

- **GIVEN** a TUI that reads the stream of a thread with no turn
- **WHEN** the end of a background call starts a wake turn
- **THEN** the TUI shows the notification and the reply of the turn, and it sent no message

#### Scenario: A broken stream continues from its cursor

- **GIVEN** a stream that breaks after the first text of a turn
- **WHEN** the TUI opens the stream again
- **THEN** it sends the cursor of the last event, and the assistant message holds the whole text one time

#### Scenario: A load started for a swapped-away session never lands

- **WHEN** `loadMessages` is in flight for session A and `resetHotState` runs for a swap to session B
- **THEN** the session-A load drops without a write

#### Scenario: A superseded load never reaches the store

- **GIVEN** two transcript loads for the same session, the older resolving last
- **WHEN** both complete
- **THEN** the store holds the newer transcript

### Requirement: A queued message can be sent now

A message of this client that waits in the inbox for 3 s MUST offer "send now". The action MUST send `POST {T}/turns/:turnId/interrupt` for the live turn. The turn then stops its model request and takes the message, and the stream removes the text of the stopped request. When the turn runs no model request, a notice MUST say that the turn takes the message at its next step.

The action MUST have two bindings: Ctrl+Enter, and `<leader> enter`. Ctrl+Enter reaches the TUI only on a terminal with the kitty keyboard protocol, and each other terminal gives a plain Enter. The suffix of the queued message MUST name the binding that works on this terminal, and the withdraw key of the newest queued message. The help overlay MUST list the two bindings while a message can be sent now.

#### Scenario: Send now on a terminal with no kitty protocol

- **GIVEN** a message that waits in the inbox for 3 s, on tmux
- **WHEN** the user pushes Ctrl+X, then Enter
- **THEN** the TUI sends the interrupt of the turn, and the suffix named `ctrl+x enter` before

### Requirement: The session rail shows why the thread waits for the person

The stream of the thread gives the attention of the thread. The session rail MUST show it: a muted `new results, continue the conversation` for the reason `results`, and the attention glyph with the title for `approval` and `ask`. An attention of `null` MUST remove the line.

#### Scenario: Results of a background call

- **GIVEN** a background call that ended while the thread had no turn and no credential
- **WHEN** the stream gives the attention `results`
- **THEN** the rail shows `new results, continue the conversation`, with no attention glyph

### Requirement: A submit during a turn sends the message

A submit MUST always send. The TUI MUST show the message at once with the delivery state `sending`. The 202 answer `queued` MUST make it `queued`, below the live turn. The answer `started` MUST clear the state. A failed send MUST make it `not delivered`, and it MUST raise the banner. When the turn takes the message, its `message-start` MUST move it to that place with the state `taken`. A stop of the opener that withdraws the message MUST make it `not delivered`.

#### Scenario: A message during a turn

- **GIVEN** a turn that runs
- **WHEN** the user submits a message
- **THEN** the TUI posts it at once, and it shows the message below the turn as `queued`
- **AND** at the step boundary that takes it, the message moves to its place as `taken`

### Requirement: A delta-less final segment renders after a mid-turn part

The chat SHALL render the engine's `fallbackText` as a message part whenever a turn's streamed text
buffer is empty at completion and that fallback is non-empty. This SHALL hold even when a non-text
part (a tool chip, a plan card, a run card) arrived mid-turn and sealed the prior streaming segment:
the chat SHALL open a fresh streaming segment for the fallback so it lands **after** the part that
interrupted the prose, matching the order a transcript reload produces.

An empty streamed buffer at turn end means no delta arrived since the last seal, and therefore that the
final assistant message's text never streamed — so the fallback is never a duplicate of text already on
screen.

#### Scenario: Prose, then a tool, then a delta-less answer

- **WHEN** a turn streams prose, runs a tool, emits no further text deltas, and the engine returns a non-empty `fallbackText`
- **THEN** the assistant message SHALL render the prose, then the tool chip, then the fallback text as a trailing part

#### Scenario: A streamed answer is not duplicated

- **WHEN** a turn's final assistant text arrived as deltas and is still in the streamed buffer at completion
- **THEN** the fallback text SHALL NOT be rendered a second time

#### Scenario: A turn ending on a card leaves no empty part

- **WHEN** a turn's last event is a plan card and the engine's `fallbackText` is empty
- **THEN** no trailing empty text part SHALL be appended

### Requirement: The user can re-trigger profiling manually

The TUI MUST offer a deliberate re-profile action: a command-palette entry, and a keybound action inside the DATA PROFILE details dialog (per `sidebar-live`). The two surfaces MUST use one path: the hold of the transfers, then `POST {A}/data-profile/rerun`. The server forces the stage → seed → trigger sequence with no drift test. A completed row restarts through the CAS of the trigger. A `failed` row is retry-claimed and started. A `running` profile MUST refuse with a notice and start nothing.

Each outcome MUST show as a notice and poke the live store of the sidebar. A refusal of the sandbox gate of the server (409 `conflict`) MUST show as a could-not-start notice with the line of the server. When a re-profile cannot start, each surface degrades in its own way. The palette entry refuses with a notice before the runtime is `ready`, or on an analysis with no resolvable inputs. The dialog action is not offered: no footer hint and no binding (per `sidebar-live`).

#### Scenario: Re-profile restarts a completed profile

- **WHEN** the user invokes "Re-profile data" on an analysis whose profile completed — drifted or not
- **THEN** the profile workflow restarts, a notice reports it, and the sidebar shows it running

#### Scenario: Re-profile recovers a failed profile

- **WHEN** the user invokes the re-profile action on an analysis whose profile status is `failed`
- **THEN** the failed row is retry-claimed, the workflow starts, and the failure state clears from the sidebar

#### Scenario: Re-profile while running refuses

- **WHEN** the user invokes the re-profile action while a profile is running
- **THEN** a notice says a run is already in progress and no duplicate workflow starts

#### Scenario: Re-profile on a machine with no sandbox image

- **GIVEN** an analysis with inputs, and no sandbox image in the engine
- **WHEN** the user pushes the re-profile key in the DATA PROFILE details dialog
- **THEN** the server refuses the drive, and a could-not-start notice names `inflexa sandbox pull`

### Requirement: A finished turn displays what it cost

The TUI SHALL render what the turn consumed on the completed assistant message, alongside the
duration it already stamps there, as an input figure and an output figure — never as one combined
number, since the rollup's remaining quantities are breakdowns of those two. The display SHALL
distinguish "nothing was reported" from "zero was spent" by rendering nothing at all in the former
case, and SHALL NOT block, delay, or alter the message's other content when the rollup is absent.

#### Scenario: A completed turn shows its tokens beside its duration

- **WHEN** a turn completes and its provider reported usage
- **THEN** the assistant message's meta line carries the turn's input and output figures next to its elapsed time

#### Scenario: A turn with no reported usage shows no token figure

- **WHEN** a turn completes and no call reported usage
- **THEN** the meta line shows the duration alone, with no zero and no placeholder

#### Scenario: The meta line never shows a summed token count

- **WHEN** a turn's rollup carries cache-read or reasoning counts alongside its input and output counts
- **THEN** the meta line still shows two figures, neither of which has the cache or reasoning counts added into it

### Requirement: A tool chip's duration comes from the harness when the event reports one

The emit adapter SHALL take a tool call's duration from `tool-finished` when that event carries one, and SHALL fall back to its own observation — the elapsed time between receiving that call's started and finished events — when it does not.

The local observation SHALL be retained for the fallback and for pairing an unmatched finished event to its part. Its role narrows; it is not removed.

The reported figure SHALL be the harness figure whenever the event carries one, and zero is such a figure. A sub-millisecond call reports a real `0`. Thus the fallback SHALL be a null-coalescing test and not a truthiness test.

A chip whose call never reported a duration SHALL display none. It SHALL NOT substitute an elapsed time that the adapter observed across a whole round. This governs the interrupted turn: a call still open when the turn ends receives no `tool-finished`, so nothing measured it. The adapter receives every start of a round together, so the time since a start stamp is the round's. A multi-call round would then strand some chips, each with one identical figure. That is the false claim this requirement removes.

The duration is live-only. The persisted conversation display records a call's outcome and detail and carries no duration field, so a replayed turn SHALL render its chips without one. A reader therefore cannot distinguish an unmeasured call from an unpersisted one, which is accepted: the duration is a diagnostic of the live turn, and reconstructing history is out of scope.

The adapter's own bracket cannot measure a call. The harness emits every `tool-started` for a dispatch round before it dispatches anything and every `tool-finished` after the round settles, so the interval between the two events is the round's, and every call in a multi-call round is observed with the same figure. That is invisible while chips are indistinguishable and becomes a false claim once each carries its own detail — three visibly different calls each asserting one duration. Only the harness can measure an individual call, so the reported figure SHALL be its measurement wherever it is available.

#### Scenario: Concurrent calls in one round report their own durations

- **GIVEN** a dispatch round of several tool calls whose finished events carry differing `durationMs` values
- **WHEN** the chips settle
- **THEN** each chip reports its own event's figure, and a fast call does not display a slow sibling's

#### Scenario: An event without a duration falls back to local observation

- **GIVEN** a `tool-finished` event carrying no `durationMs`
- **WHEN** the chip settles
- **THEN** it reports the elapsed time the adapter observed, rather than no duration

#### Scenario: An unpaired finished event still renders

- **GIVEN** a `tool-finished` event for which no started event was received
- **WHEN** the adapter handles it
- **THEN** a finished part is appended, carrying the event's duration when it has one and none otherwise

### Requirement: A chat turn append names the person who sent it

The shared turn engine MUST stamp the author of the turn on the append. The author is the
email of the signed-in identity of the cli. One identity rule answers "who is the user" for
the cli, thus a transcript and a provenance document name the same person.

The engine MUST read the identity when the turn OPENS, before the agent loop. The author is
who sent the message, thus the value comes from the moment of the message. A sign-out during
a turn MUST NOT erase the author of that turn. A sign-in or a sign-out between two turns
changes the author of the next turn, thus no stale value survives.

Each failure of the identity read MUST give no author. The read fails in each of these
conditions:

- The cli holds no stored session.
- The cli cannot read the stored session, or the schema refuses it.
- The token does not decode, or it holds no email.

An absent author MUST be absent, never an empty string and never a placeholder. Thus it
never reads as a real sender. The absence rides the normal path: it ends no turn and it
reports no error.

The append MUST carry the author that the read gave, and it MUST NOT carry a different one.
A turn that the user interrupts stamps the author. A turn that fails
inside the agent loop stamps the author. A turn that the
engine refuses before the agent loop appends nothing, thus it stores no author. Both chat
surfaces drive the one engine. Thus the TUI chat and the dev REPL stamp the author under one
rule, and neither supplies its own.

The identity of the agent session MUST NOT change. It stays the fixed local value that the
ask grants and the harness scope key on. The author of the turn and the identity of the
session are two different facts.

#### Scenario: A signed-in user stamps the turn

- **WHEN** a signed-in user sends a message and the turn completes
- **THEN** the append carries the email of that user as the author of the turn

#### Scenario: A signed-out user stamps nothing

- **WHEN** a user with no stored session sends a message
- **THEN** the append carries no author, and the turn completes the same as a signed-in turn

#### Scenario: A session that gives no email stamps nothing

- **WHEN** the stored session gives no email, because it does not read, does not parse, does not decode, or holds no email claim
- **THEN** the append carries no author, and no error reaches the surface

#### Scenario: An interrupted turn keeps its author

- **WHEN** a signed-in user interrupts a turn after the reply started
- **THEN** the append of the partial turn carries the same author as a completed turn

#### Scenario: A failed turn keeps its author

- **WHEN** the agent loop of a signed-in user throws
- **THEN** the append of the user message alone carries that author

#### Scenario: The next turn reads the identity again

- **WHEN** the signed-in identity changes between two turns of one engine
- **THEN** each turn stamps the identity of its own moment, and no turn stamps a held value

#### Scenario: One engine stamps both surfaces

- **WHEN** the TUI chat and the dev REPL each run a turn for the same signed-in user
- **THEN** both appends carry that one author, and neither surface passes an author of its own

### Requirement: A reloaded thread shows each call's detail and outcome

A reloaded tool call MUST show the detail that its live chip showed. This includes a tool that the embedder gives as a host tool. A reloaded call MUST also show its own outcome: a call that failed live renders as failed, and a refused call renders as denied. A reload that shows each call as a success tells the user that a failed call succeeded.

The harness records what a turn displayed when the turn displays it. The local server replays that record with `storedMessagesToChat`, and the store mounts the replayed parts with no change. The reload MUST NOT compute the detail or the outcome again at read time. It MUST NOT read them from the current schema of a tool or from the state of the workspace. Thus the transcript of a past turn does not change with the code of today.

The TUI MUST NOT ask for a transcript before the boot store reaches `ready`, because the server reads the thread from Postgres through its runtime.

#### Scenario: A reloaded call shows the detail its live chip showed

- **GIVEN** a stored turn whose tool declared a call description
- **WHEN** the thread reloads
- **THEN** the tool-call part carries the same detail that the live turn rendered

#### Scenario: A host tool keeps its detail across reload

- **GIVEN** a stored call to a tool that the embedder gives as a host tool
- **WHEN** the thread reloads
- **THEN** its detail is present, not dropped

#### Scenario: A reloaded failed call renders as failed

- **GIVEN** a stored turn that holds a tool call with an error result
- **WHEN** the thread reloads
- **THEN** the tool block shows the error status, not `ok`

#### Scenario: A reloaded refused call renders as denied

- **GIVEN** a stored turn that holds a tool call whose approval was rejected
- **WHEN** the thread reloads
- **THEN** the tool block shows the denied status, not the error status

#### Scenario: Reload before boot completes does not fail

- **GIVEN** a chat whose boot store is not `ready`
- **WHEN** the chat binds a session
- **THEN** the TUI sends no transcript read and mounts nothing, and the load runs at the ready edge

### Requirement: The thread binds one-to-one to the session through the local server

The pg conversation thread SHALL be the session identity — one id, one store. The TUI SHALL carry
the thread id in the workspace scope (minted at open when no existing thread is picked; the first
turn creates the row in the server), so thread resolution, the session picker, and in-place swaps
need no additional selection UI and no second identity store. The transcript's source of truth SHALL
be the pg thread, which the TUI reads through the local server (`GET {T}/messages`: the harness
replay of the stored messages). Thread titles SHALL be pg-owned: seeded from the first user message
and renamed through the server (`PATCH {T}`). Swapping sessions SHALL rebind the thread scope and
reload the transcript; swapping to a different analysis SHALL additionally abort any in-flight turn,
read the target analysis from the server before the swap (`GET {A}`), and re-run the profile parity
check. That read takes the instance lock of the target analysis in the server: a lock that a
different process holds SHALL refuse the swap with a notice. The server keeps the lock of each
analysis that it opened until it exits, thus a swap releases no lock, and two clients of one server
can show one analysis.

#### Scenario: Resuming a session resumes its thread

- **WHEN** the user reopens an analysis whose thread has prior harness turns
- **THEN** the transcript renders those turns from the pg thread and the next message appends to the same thread

#### Scenario: Rename writes the pg title

- **WHEN** the user renames the open session
- **THEN** the server persists the pg title and every session surface (sidebar, picker) reflects it

#### Scenario: Analysis swap refused when held elsewhere

- **WHEN** the user switches to an analysis already open in another inflexa process
- **THEN** the swap is refused with a notice naming the conflict and the current chat stays bound

#### Scenario: Two clients of one server open one analysis

- **WHEN** a second TUI that uses the same server opens the analysis that the first TUI shows
- **THEN** the open succeeds, because the server already holds the lock of that analysis

### Requirement: The local server keeps the data profile at parity, and the TUI asks at its edges

The TUI MUST keep the data profile at managed parity with the **current input set** of the analysis. The local server runs each drive. The TUI MUST ask the server for the chat context (`GET {A}/chat-context`), which runs the open drive of `data-profile-launch`, at two edges:

- when the boot store reaches `ready` with an analysis open, and again when the open analysis changes in place. The ask is de-duplicated by the analysis id, thus a repaint or a settled boot phase does not ask again.
- one time when a profile that the sidebar saw `running` reaches a terminal state for the same analysis. The state is `completed` **or** `failed`, thus the work that the running skip deferred goes out on each outcome.

Each of these drives MUST wait while a transfer is live, per `package-store-transfers`. Then the server decides if a sandbox can start, per `local-server`. A refusal of its gate gives the outcome `failed` with the line of the gate.

The server MUST re-profile after an input change itself, from each writer in its process: an input route of a client, and the `manage_inputs` tool inside a turn. Each change arms a 500 ms trailing debounce for its analysis, thus a batch edit gives one input-change drive. The change waits for the ready runtime and for the sandbox gate, per `local-server`. No TUI edge watches the inputs, and the re-profile runs when no TUI is open. After an input change of this client, the TUI MUST read the sidebar again. The `workPending` flag of the data profile keeps the poll fast until the row shows the drive.

The server MUST **serialize** each drive of one analysis through one queue for each analysis: the open drive, the input-change drive, and the deliberate re-profile. Only one drive runs its materialize → seed → trigger sequence at a time. A drive that arrives while another runs MUST queue behind it and MUST NOT drop, because the edges fire when state changed. The CAS of the ledger runs only after the staging, thus it cannot give this serialization. Concurrent `stageInputs` calls on one workspace tree race the delete of the tree reconciliation. A concurrent clear can also null `seed_input_count` between the seed write and the trigger of a different drive. What a drive decides is the contract of `data-profile-launch`: the materialization, the profile decision, the clear of an emptied set, and the running skip.

Each ask MUST name the open session as its thread (see `local-server`). The deliberate re-profile MUST do the same. The drive MUST take the session that is open at its start, also before the rail loads the row of the session. The server gives no thread for a session with no row.

The TUI MUST map the outcome of a drive that it asked for onto notices. A trigger raises a profiling or re-profiling notice. A clear raises an informational notice that the analysis has no inputs. A failure raises a could-not-start notice with its reason. Each other outcome is silent. A trigger and a clear MUST poke the live store of the sidebar, because they change the ledger outside its own refresh triggers.

The chat MUST NOT wait for the profile state. The server answers when the trigger is dispatched, never at the end of the profile. A drive whose analysis was swapped away during its request MUST drop its notice and its poke of the sidebar. The drive itself completes in the server.

#### Scenario: First open of an analysis with inputs profiles it

- **WHEN** the TUI opens an analysis that has inputs but has never been profiled
- **THEN** the profile workflow is triggered without blocking the chat, and a notice reports it started

#### Scenario: Chat is never blocked on the profile

- **WHEN** the chat-context drive triggers a profile workflow on chat open
- **THEN** the chat accepts turns immediately and the server answers as soon as the trigger is dispatched

#### Scenario: Chat is usable while the profile runs

- **WHEN** the profile workflow is still running
- **THEN** a submitted message runs a normal turn (no gate, no refusal)

#### Scenario: Adding an input to a profiled analysis re-profiles it

- **GIVEN** an analysis whose profile completed, and a server whose runtime is ready
- **WHEN** an input is added through the file picker, a command, or the `manage_inputs` tool of the agent
- **THEN** the server re-triggers the profile with no further user action, and the sidebar shows the profile running at its next read

#### Scenario: A burst of input edits gives one drive

- **WHEN** one edit removes some inputs of an analysis
- **THEN** the server runs one input-change drive after the burst, not one drive for each input

#### Scenario: A run that fails still releases work deferred by the running-skip

- **GIVEN** inputs changed while a profile was running, so the drive skipped
- **WHEN** that profile reaches `failed` rather than `completed`
- **THEN** the terminal-state edge asks for the chat context again, and the server materializes the changed input set

#### Scenario: Edits during a running profile are caught at completion

- **WHEN** inputs change while a profile is running
- **THEN** the drive skips (already running), and when that profile completes the TUI asks again and the server acts on the changed set

#### Scenario: Two drives of one analysis do not race the workspace tree

- **WHEN** an input-change drive and a chat-context drive arrive for one analysis while a drive of that analysis is staging
- **THEN** the later drives run only after the first completes
- **AND** `stageInputs` never runs concurrently for one analysis

#### Scenario: A clear cannot wipe a concurrent drive's seed

- **WHEN** one drive observes an emptied input set and clears the ledger while another drive is seeding a non-empty set
- **THEN** the two do not interleave, and no drive reports a start failure that the clear of the other caused

#### Scenario: Removing every input clears the profile

- **WHEN** the user removes the last input of an analysis with a completed profile
- **THEN** the server clears the profile, and the DATA PROFILE section returns to "not profiled" at its next read

#### Scenario: A swap drops a stale notice

- **WHEN** the user swaps to a different analysis while a chat-context request for the first analysis is in flight
- **THEN** the TUI raises no notice and pokes no sidebar read for the first analysis

#### Scenario: A profile that a chat starts reports to the chat

- **GIVEN** an open conversation of an analysis that was never profiled
- **WHEN** the TUI asks for the chat context
- **THEN** the ask names the conversation, and the end of the profile is an item of the conversation

#### Scenario: A chat open while the catalog downloads

- **GIVEN** a live catalog transfer, and an analysis with inputs that was never profiled
- **WHEN** the TUI opens the analysis
- **THEN** the drive waits with one notice, and it goes to the server when the transfer ends

### Requirement: The TUI shows the work of a different client on the open thread

The stream of the thread gives each turn of the thread, also the turn of a different client. Thus the TUI MUST show that turn live, with its user message, the same as a turn of this client. At each tick of its poll, the TUI MUST also read the row of the thread (`GET {T}`) for the session rail: a title that a different client gave, or the row that the first turn of a different client made. The rail MUST write only when the row moved.

#### Scenario: A turn of a different client

- **GIVEN** two TUIs on one thread of one server
- **WHEN** the first TUI sends a message
- **THEN** the second TUI shows the message and the turn live, and the turn ends idle on both

### Requirement: The transcript shows each message between the chat and an agent instance as one quiet line

The transcript MUST show each message between the chat agent and an agent instance as one muted line. The line gives the direction and the handle of the instance:

- A call of `start_agent` MUST read "started the planner agent", with the role of the call. A call of `send_to_agent` that started a turn of the instance MUST read "asked the planner-1", with the handle of the call. Each line also gives the state of the background call: `works`, `reported`, `failed`, `stopped`, or `interrupted`.
- A call of `send_to_agent` that ended at once answered a question of the instance, or left a message for its running turn. It MUST read "messaged the planner-1".
- A call that failed or that a person denied MUST keep its tool block, because its error is the information.
- An `agent.ask` notification MUST read "the planner-1 asks" with the question.
- The `call.done` notification of a call to an instance MUST read "the planner-1 reported". The handle comes from the header of the report. The plan card of the report comes from the parts of the call.

A progress note of an instance MUST NOT add a line. The `item` event of the note MUST write the latest note as the activity line of the newest call to that instance whose turn runs. A later note replaces it. The `agent.progress` notification that a turn takes MUST NOT show. The TUI MUST find the handle of the sender from the agent list of the thread.

#### Scenario: The planner asks and reports

- **GIVEN** a chat turn that called `start_agent` with the role planner
- **WHEN** the planner-1 asks "Which organism?", the chat agent answers with `send_to_agent`, and the planner reports
- **THEN** the transcript shows "started the planner agent", "the planner-1 asks: Which organism?", "messaged the planner-1", and "the planner-1 reported"

#### Scenario: Progress updates the line of the call

- **GIVEN** a call of `start_agent` whose planner works
- **WHEN** the planner sends two progress notes
- **THEN** the line of the call shows the second note, and the transcript has no line for the notes

### Requirement: The TUI opens the conversation of an agent instance read-only

A click on an agent row of the rail MUST show the conversation of that instance in the chat view, in place of the chat. The leader key `g` MUST do the same. With more than one instance, the key MUST open a picker of the instances. Esc MUST show the chat again.

The view MUST read the stream of the instance thread from its start (`GET {T}/stream?from=start`). After a break, it MUST continue from the cursor of the last event. The view MUST show the messages that the instance got, each turn of the instance, and each call of each turn. The view MUST read the calls at each depth of the frames. Its header MUST give the handle, the state, and the generation of the instance.

The view MUST have no input and no stop, because only the chat agent sends to an instance. The chat MUST stay mounted under the view, thus its stream and its scroll position stay. A swap of the open thread MUST close the view.

#### Scenario: A person reads the planner

- **GIVEN** a conversation whose planner reported a plan
- **WHEN** the person clicks the planner row of the rail
- **THEN** the chat view shows the message to the planner, its turn, and the calls of its turn
- **AND** Esc returns to the chat with its transcript as before

### Requirement: A sub-agent iteration shows as thinking

A sub-agent frame of the type `iteration` marks the start of a model request of that sub-agent. It MUST set the activity line of the running tool call to `<agentId>: thinking`. The TUI and the dev `chat` REPL MUST use one reader of the label, thus the two show the same line. A sub-agent between two tool calls thus shows that it thinks, not the line of its last call. The root agent gives no `iteration` frame.

#### Scenario: The planner thinks between two calls

- **GIVEN** a turn whose tool call runs the planner
- **WHEN** the planner finishes a tool call and starts its next model request
- **THEN** the activity line of the running tool call reads `planner: thinking`

### Requirement: A turn records what it displayed and persists it with the turn

The turn engine SHALL wrap its event sink in the harness display recorder and persist the recorded projection in the same append as the turn's model messages and its usage rollup.

Every producer of a displayed event SHALL emit through that recorded sink. The streaming provider wrapper and the approval binding SHALL therefore be constructed over the sink the engine supplies, not over one captured beforehand: both reach the live surface correctly either way, and a turn whose text deltas or approval parts bypassed the recorder replays missing most of what the user saw.

The projection SHALL be taken on every phase that reaches the append — completed, aborted, and failed — for the same reason the rollup is. An aborted turn displayed real work, and its projection is what the retract window renders.

#### Scenario: A completed turn stores its projection

- **GIVEN** a turn that streamed text and emitted a card
- **WHEN** it completes
- **THEN** the append carries a display projection holding both, in the order they were shown

#### Scenario: An aborted turn stores what it displayed

- **GIVEN** a turn interrupted after emitting part of its reply
- **WHEN** the engine persists the partial turn
- **THEN** the append carries the projection of what was shown, marked interrupted

#### Scenario: Provider text reaches the recorder

- **GIVEN** a turn whose reply arrives as provider text deltas
- **WHEN** the turn is reloaded
- **THEN** the reply is present, having been recorded rather than reconstructed

#### Scenario: An approval part reaches the recorder

- **GIVEN** a turn in which a tool requested approval and the user answered
- **WHEN** the turn is reloaded
- **THEN** the approval card is present in its terminal state

### Requirement: A run-outcome record carries its own projection

A record of out-of-band work appended to a thread SHALL be appended through the harness's record constructor, so it carries both its model message and its display projection.

A record appended without one is stored and read by the model but never displayed — a durable write that succeeds and then is invisible, with nothing to indicate why.

#### Scenario: An appended run outcome is visible in the transcript

- **GIVEN** a completed run whose outcome is recorded to the thread
- **WHEN** the thread is reloaded
- **THEN** the record renders as an event message

### Requirement: An incomplete call renders as running

A reloaded tool call whose recorded outcome is `incomplete` SHALL render as running, and MUST NOT be reported as a success or as a failure.

`incomplete` is what the harness observed: a dispatch and no completion, because the turn was cut off mid-call. Reporting `ok` would claim a result the tool never returned; reporting an error would claim a failure it never had. It reads correctly because the message it sits in carries the interruption badge: the marker and the badge together are what say "in flight when the turn was cut off", so a renderer MUST NOT show one without the other.

The mapping from a recorded outcome to a rendered status SHALL be total and exhaustive over the harness's outcome union, with no default arm and no fallback for an unrecognized value. The harness carries a call's whole terminal state in one field precisely so a host need infer nothing; an exhaustive mapping is what converts a state added later into a build failure here rather than a silent mis-render, and it is what keeps two hosts reading the same projection from disagreeing about what a call did.

#### Scenario: An interrupted call renders as running beside the interruption badge

- **GIVEN** a persisted turn interrupted while a tool call was in flight
- **WHEN** the thread is reloaded
- **THEN** the call's recorded outcome is `incomplete`, it renders as running, and its message carries the interruption badge

#### Scenario: A newly added outcome does not compile silently

- **GIVEN** the harness widens its recorded-outcome union
- **WHEN** the host is rebuilt
- **THEN** the status mapping fails to compile until the new state is handled

### Requirement: The TUI drops the text of a superseded model attempt

The TUI MUST apply a `text-superseded` frame of the top-level agent with `applyChatFrame` of the harness. The assistant message then loses the last `length` characters of its text. When the streaming text part holds that text, the streaming signal MUST lose it too. The text of the new attempt MUST then continue the same text part. A `text-superseded` frame of a sub-agent MUST change nothing.

#### Scenario: A read during a recovery shows the reply one time

- **GIVEN** a turn whose stream gives the text `Hello wor`, then a `text-superseded` frame with `length` 9, and then the text `Hello world.`
- **WHEN** the TUI applies the frames
- **THEN** the assistant message shows `Hello world.` one time, and not `Hello wor`

#### Scenario: A sealed text loses the superseded text

- **GIVEN** a turn whose streaming text part sealed into the store before the `text-superseded` frame came
- **WHEN** the TUI applies the frame
- **THEN** the stored text part loses the last `length` characters, and the other parts do not change

### Requirement: A paused turn docks a pause prompt

When the stream of a turn gives a `data-pause` frame with the state `retrying` or `paused`, the TUI MUST dock a pause prompt above the chat bar. The prompt MUST take the form of the docked ask prompt (see the `tui-ask-approval` capability). It MUST give the cause in words. It MUST also give the reason of the host for the cause `host`, and the remedy of the server for the cause `credential`. In `retrying`, it MUST give the attempt and the time of the next retry.

The prompt MUST give two actions on focus-gated keys: resume and stop. In `retrying`, the label of resume is "retry now". Resume MUST send `POST {A}/paused-work/:workId/resume` with the turn id. Stop MUST send the abort of the turn. A frame with the state `running` MUST remove the prompt.

A paused sub-agent of the turn MUST dock the same prompt, because the resume of the turn also resumes it. The design gallery MUST exhibit the prompt in its two states.

#### Scenario: A billing pause asks the user

- **GIVEN** a turn whose model request fails with a `suspend` error with the reason `payment_required`
- **WHEN** the TUI gets the `data-pause` frame
- **THEN** the prompt shows the reason `payment_required`, and the actions resume and stop

#### Scenario: Retry now ends a wait of the timer

- **GIVEN** a turn that waits in `retrying` with the attempt 2
- **WHEN** the user pushes the resume key
- **THEN** the TUI sends the resume, and the prompt goes at the frame `running`

#### Scenario: A stop of a paused turn

- **WHEN** the user pushes the stop key of the prompt
- **THEN** the turn ends as aborted, and the chat returns to idle

### Requirement: The TUI shows the paused work of the open analysis

At the open of an analysis and at each poll tick, the TUI MUST read the paused work of the analysis. The sidebar MUST mark a paused run and a paused profile, and their detail dialogs MUST give the cause. A palette command MUST list the paused work of the analysis in a select dialog, and it MUST resume the item that the user selects.

The stream of the open thread gives the frames of a paused turn, also of a turn that a recovery runs after a restart. Thus its `data-pause` frame docks the pause prompt.

#### Scenario: A paused run after a restart

- **GIVEN** a run whose step waits in `paused`, and a TUI that starts
- **WHEN** the TUI opens the analysis
- **THEN** the sidebar marks the run as paused, and the palette command lists it

#### Scenario: A paused turn after a restart

- **GIVEN** a turn of the open thread that waits in `paused`
- **WHEN** the TUI opens the thread
- **THEN** the stream gives the frames of the turn, and the TUI docks the pause prompt

### Requirement: The header shows a retry of a model request

While a turn of this client runs, a `data-model-retry` frame MUST set the state segment of the header to `retrying the model request (n/max, reason)`. The reason is `HTTP <status>`, or `no connection` for a retry with no status. The next frame of the turn MUST clear it, and the header then reads `thinking` again. The part MUST NOT land in the transcript. The design gallery MUST show the state.

#### Scenario: A retry, then the reply

- **WHEN** the turn sends a `data-model-retry` frame with the retry 2 of 10 and the status `503`, and then a text delta
- **THEN** the header reads `retrying the model request (2/10, HTTP 503)` until the text delta, and the transcript holds no part of the retry

### Requirement: The pause prompt holds a turn that waits to retry

In `retrying`, the pause prompt MUST offer `h` hold, between `r` retry now and `s` stop. A hold MUST send `POST {A}/paused-work/:workId/hold` for the turn, and the `paused` frame of each wait then updates the prompt. In `paused`, the prompt MUST NOT offer the hold, and `h` does nothing.

#### Scenario: A hold of a turn that waits to retry

- **GIVEN** a docked pause prompt in `retrying` that holds the focus
- **WHEN** the person pushes `h`
- **THEN** the TUI holds the turn, and the prompt reads "The turn is paused" when the `paused` frame arrives
