## MODIFIED Requirements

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
