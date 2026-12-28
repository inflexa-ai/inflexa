## ADDED Requirements

### Requirement: A conversation knows the pinned findings of the project

At each turn of a `conversation` thread, the preparation MUST call the gate `listPinnedFindings`, when the host gives it, and take the newest 30 pins. It MUST drop a pin whose analysis is not the own one and not in the view of the session, and a pin with an id that is not safe. For each other finding, the record MUST give the analysis, the id, the verdict, whether it is contested, and the text of the memory, cut to 240 characters.

#### Scenario: A finding of another analysis is pinned

- **GIVEN** a pinned finding of another analysis of the project
- **WHEN** a person opens a conversation of a new analysis of the project
- **THEN** the first turn has one `pinned-findings` record with the finding and the name of its analysis, and the next turn adds none

#### Scenario: An analysis that the session cannot read

- **WHEN** the host gives a pin of an analysis that the view of the session does not hold
- **THEN** the record holds nothing of this pin

#### Scenario: The last pin goes

- **GIVEN** a conversation whose window holds a `pinned-findings` record
- **WHEN** no finding of the project is pinned any more
- **THEN** the next turn adds one record that says so

### Requirement: The record never denies an older pin

When the record can show none of the newest 30 pins and older pins exist, it MUST give the count of the older ones, and MUST NOT say that no finding is pinned.

#### Scenario: The newest pins are not readable

- **GIVEN** 31 pins, of which the session can read only the oldest
- **WHEN** the turn is prepared
- **THEN** the record says that 1 finding of the project is pinned and not in the list

### Requirement: A lost right takes the pinned findings out of older messages

A `pinned-findings` record MUST name each other analysis whose finding it shows. Before each model request, and before each pass of the observation log, the guard MUST decide these analyses with the session of the request. When the session cannot read one of them, or when the decision fails, the request MUST hold a text with no content in place of the record. The stored row does not change. An unpin MUST NOT withhold an older record.

#### Scenario: A person loses the right to an analysis

- **GIVEN** a conversation whose window holds a record with a finding of another analysis
- **WHEN** the person cannot read this analysis any more, and sends the next message
- **THEN** the request holds nothing of the finding, also not in the older record

#### Scenario: A person unpins a finding

- **GIVEN** a conversation whose window holds a record with a finding
- **WHEN** the finding is not pinned any more
- **THEN** the older record stays byte-identical, and the next turn adds one record with the new list

### Requirement: The record of the pins has a bound, and never stops a turn

The record MUST have at most 6,000 characters, and MUST give the count of the pins that it does not show. A failure of the gate, of the view, or of the memory MUST NOT stop the turn: the turn adds no record, and the log gets a warning.

#### Scenario: The service of the pins is down

- **WHEN** the gate gives a failure
- **THEN** the turn runs, and it keeps the last record of the thread

## MODIFIED Requirements

### Requirement: The per-turn context is a record after the user message

The preparation MUST put the per-turn context after the user message of the turn, as `user` messages. Each message is a context record of one kind:

- `project-map`: the project map of the session, when present.
- `pinned-findings`: the findings that the persons of the project pinned, in a `conversation` thread of a host with the gate `listPinnedFindings`.
- `agent-roster`: the roster of the agent instances of the thread, when the thread has an instance (see the agent-instances capability).
- `memory-card` or `memory-delta`: the records returned by `MemoryPort.readTurn` for a `conversation` thread. A `report` thread gets a `memory-card` with the preferences of the person alone (see the report-session-agent capability).

The order of the records MUST be: project map, pinned findings, agent roster, memory records. The text of a record MUST start with the tag of its kind in square brackets, on its own line.

A record MUST NOT be a `system` message. The agent writes memory from data that it read, and the harness does not trust that data. Also, Claude Sonnet 5 refuses a `system` message inside the conversation.

For `project-map`, `pinned-findings`, and `agent-roster`, the preparation MUST add a record only when the history window holds no record of that kind, or when the hash of the new text differs from the latest record of that kind in the window. For memory records, the preparation MUST pass `fresh: true` when the history window holds no `memory-card` record (first turn or after compaction) and `fresh: false` with the latest stored memory cursor otherwise; when `readTurn` returns no records, the turn MUST add no memory record, keeping the prefix append-only and byte-identical to earlier rows.

A record carries its kind, its hash, and (for memory records) its memory cursor in the harness namespace, and it is a synthetic message (see the ai-sdk-message-storage capability). Thus it opens no turn, and the display skips it.

A stored thread can hold a record of the kind `analysis-context`. The harness MUST read it as a context record, and it MUST NOT add a record of that kind.

#### Scenario: A first turn gets each record after the user message

- **GIVEN** a `conversation` thread with no stored record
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

#### Scenario: A stored thread with an analysis-context record loads

- **GIVEN** a thread whose stored turn holds an `analysis-context` record, and an analysis row with a text in its `context` column
- **WHEN** the next turn is prepared
- **THEN** the history holds the stored record unchanged, as a context record of the kind `analysis-context`
- **AND** the new records of the turn hold no `analysis-context` record
