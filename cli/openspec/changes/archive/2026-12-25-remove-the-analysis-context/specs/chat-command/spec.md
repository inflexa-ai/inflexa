## MODIFIED Requirements

### Requirement: The turn loop runs through the harness app-fn seam

Each REPL turn MUST be one turn of the chat route of the local server, the same route that the TUI chat sends to. The REPL sends `POST {T}/chat`, and it reads the stream of the thread until the end of that turn. The REPL MUST NOT run a turn in its own process, and it MUST NOT carry its own copy of the turn body.

The server runs each turn through ONE shared turn-engine module, which runs the chat turn of the harness:

1. The harness opens the turn: the ownership gate, the title seed, and the message assembly.
2. The harness runs the agent that it resolves for the thread's type. The run takes the provider of the booted runtime, a turn-scoped abort signal, and the frame sink of the turn.
3. The harness stores the opening, each round when it completes, and the outcome in the pg thread store.

The engine MUST NOT take a pre-selected agent from a caller.

A type that the harness refuses (`unregistered_thread_type`) MUST end before the turn opens. The agent never runs, and nothing is stored. The server refuses the request with a message that names the thread type.

The agent session MUST carry the thread id in its scope, so a plan that runs from chat stamps `cortex_runs.thread_id`. The cli MUST NOT import the DBOS SDK anywhere in the chat turn path. It MUST NOT issue raw SQL against a harness-owned table there either.

#### Scenario: A turn round-trips the thread machinery

- **WHEN** a user sends a second message in the same chat
- **THEN** the assembled context contains the persisted prior turn (token-budgeted window) and the memory records
- **AND** the new turn is appended to the same thread

#### Scenario: Chat-launched runs carry thread lineage

- **WHEN** the agent executes an approved plan during a chat
- **THEN** the resulting run row's `thread_id` equals the chat's thread id

#### Scenario: One turn engine serves both surfaces

- **WHEN** the REPL and the TUI each run a turn
- **THEN** both send `POST {T}/chat` to the local server, and neither runs a private turn sequence

#### Scenario: A conversation thread resolves the conversation agent

- **WHEN** a turn runs on a thread whose type is `conversation`
- **THEN** the engine runs the agent that the harness resolves for `conversation`, and the turn proceeds as before

#### Scenario: An unregistered thread type refuses the turn before the loop

- **WHEN** a turn runs on a thread whose type has no registered agent in this build
- **THEN** the server refuses the turn with a message that names the thread type
- **AND** the agent never runs, nothing is appended to the thread, and the REPL prints the refusal to stderr
