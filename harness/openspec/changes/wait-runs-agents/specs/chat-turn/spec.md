# Spec Delta

## MODIFIED Requirements

### Requirement: The per-turn context is a record after the user message

The preparation MUST put the per-turn context after the user message of the turn, as `user` messages. Each message is a context record of one kind:

- `analysis-context`: the analysis context of the host, when it is not null and not empty.
- `run-activity`: the Run Activity render.
- `agent-roster`: the roster of the agent instances of the thread, when the thread has an instance (see the agent-instances capability).
- `working-memory`: the working-memory render. A `report` thread gets no record of this kind.

The order of the records MUST be: analysis context, run activity, agent roster, working memory. The text of a record MUST start with the tag of its kind in square brackets, on its own line. An empty working memory MUST give a record that states that the memory is empty.

A record MUST NOT be a `system` message. The agent writes the working memory from data that it read, and the harness does not trust that data. Also, Claude Sonnet 5 refuses a `system` message inside the conversation.

The preparation MUST add a record of a kind only in two conditions:

- The history window holds no record of that kind.
- The hash of the new text differs from the hash of the latest record of that kind in the window.

Thus a turn with no change adds no record, and the prefix of the next request stays byte-identical to the stored rows.

A record carries its kind and its hash in the harness namespace, and it is a synthetic message (see the ai-sdk-message-storage capability). Thus it opens no turn, and the display skips it.

#### Scenario: A first turn gets each record after the user message

- **GIVEN** a `conversation` thread with no stored record, and a host with no analysis context
- **WHEN** a turn is prepared
- **THEN** the messages end with the user message, then the run-activity record, then the working-memory record

#### Scenario: A turn with no change adds no record

- **GIVEN** a thread whose last turn stored each kind of record, and no later change of the run activity or the working memory
- **WHEN** the next turn is prepared
- **THEN** the messages end with the user message, and each earlier message is byte-identical to its stored row

#### Scenario: A changed memory adds one record

- **GIVEN** a thread whose last turn stored each kind of record, and a working memory that changed after that turn
- **WHEN** the next turn is prepared
- **THEN** the messages end with the user message and one working-memory record with the new render

#### Scenario: An evicted record is added again

- **GIVEN** a thread whose history window no longer holds a working-memory record
- **WHEN** a turn is prepared
- **THEN** the turn adds a working-memory record, although the memory did not change

#### Scenario: A report turn gets no working-memory record

- **WHEN** a turn is prepared on a `report` thread
- **THEN** the turn adds no working-memory record

#### Scenario: An empty memory replaces an old copy

- **GIVEN** a thread whose window holds a working-memory record with entries, and a working memory that is now empty
- **WHEN** the next turn is prepared
- **THEN** the turn adds a working-memory record that states that the memory is empty
