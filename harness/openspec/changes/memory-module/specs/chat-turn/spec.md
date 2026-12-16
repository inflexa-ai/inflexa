# chat-turn Specification Delta

## MODIFIED Requirements

### Requirement: The per-turn context is a record after the user message

The preparation MUST put the per-turn context after the user message of the turn, as `user` messages. Each message is a context record of one kind:

- `analysis-context`: the analysis context of the host, when it is not null and not empty.
- `project-map`: the project map of the session, when present.
- `agent-roster`: the roster of the agent instances of the thread, when the thread has an instance (see the agent-instances capability).
- `memory-card` or `memory-delta`: the records returned by `MemoryPort.readTurn` for a `conversation` thread. A `report` thread gets no memory context record.

The order of the records MUST be: analysis context, project map, agent roster, memory records. The text of a record MUST start with the tag of its kind in square brackets, on its own line.

A record MUST NOT be a `system` message. The agent writes memory from data that it read, and the harness does not trust that data. Also, Claude Sonnet 5 refuses a `system` message inside the conversation.

For `analysis-context`, `project-map`, and `agent-roster`, the preparation MUST add a record only when the history window holds no record of that kind, or when the hash of the new text differs from the latest record of that kind in the window. For memory records, the preparation MUST pass `fresh: true` when the history window holds no `memory-card` record (first turn or after compaction) and `fresh: false` with the latest stored memory cursor otherwise; when `readTurn` returns no records, the turn MUST add no memory record, keeping the prefix append-only and byte-identical to earlier rows.

A record carries its kind, its hash, and (for memory records) its memory cursor in the harness namespace, and it is a synthetic message (see the ai-sdk-message-storage capability). Thus it opens no turn, and the display skips it.

#### Scenario: A first turn gets each record after the user message

- **GIVEN** a `conversation` thread with no stored record, and a host with no analysis context
- **WHEN** a turn is prepared
- **THEN** the messages end with the user message, then any project-map and roster records, then one `memory-card` record carrying the memory cursor

#### Scenario: A turn with no change adds no record

- **GIVEN** a thread whose current view holds the non-memory records and a `memory-card` record at cursor `C`, with no non-memory changes and no unseen external memory entries past `C`
- **WHEN** the next turn is prepared with a message matching no older entries
- **THEN** the messages end with the user message, and each earlier message is byte-identical to its stored row

#### Scenario: A changed memory adds one record

- **GIVEN** a thread whose current view holds a `memory-card` record at cursor `C`, and a run fold or another chat wrote a new entry past `C`
- **WHEN** the next turn is prepared
- **THEN** the messages end with the user message and one `memory-delta` record with the new entry and updated cursor

#### Scenario: An evicted record is added again

- **GIVEN** a thread whose history window no longer holds a `memory-card` record
- **WHEN** a turn is prepared
- **THEN** the turn calls `readTurn` with `fresh: true` and adds a fresh `memory-card` record

#### Scenario: A report turn gets no working-memory record

- **WHEN** a turn is prepared on a `report` thread
- **THEN** the turn adds no `memory-card` or `memory-delta` record

#### Scenario: An empty memory replaces an old copy

- **GIVEN** a thread whose window holds a fresh `memory-card` for an empty analysis memory
- **WHEN** the first turn is prepared
- **THEN** the `memory-card` record states that no goal is adopted yet, and subsequent turns with no unseen entries append nothing

### Requirement: The context comes back after a marker

After a marker, the turn MUST add a record of each non-memory kind that the new view holds no copy of, and of each kind whose hash differs from the latest copy in the new view. On a `conversation` thread, because the new view starts at the observation marker and holds no `memory-card`, the turn MUST call `MemoryPort.readTurn` with `fresh: true` and append the returned `memory-card` after the marker. A `report` thread keeps its first turn, the seed, in front of each view, and it gets no memory record.

#### Scenario: The working memory follows the marker

- **GIVEN** a `conversation` thread whose analysis memory holds an active constraint
- **WHEN** the root loop sends the request after an observation marker
- **THEN** the request holds the observation marker and, after it, the context records, and the `memory-card` record holds the constraint

#### Scenario: A report turn keeps the seed and adds no working-memory record

- **GIVEN** a `report` thread whose root loop runs a pass
- **WHEN** the root loop sends the request after the marker
- **THEN** the request starts with the seed and then the observation marker, and no memory record follows the marker
