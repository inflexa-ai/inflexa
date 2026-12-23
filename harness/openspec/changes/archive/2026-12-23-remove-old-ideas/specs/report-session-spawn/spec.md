## MODIFIED Requirements

### Requirement: The spawn seeds the child context at the anchor

The spawn MUST compose one context message and append it to the child transcript. The message MUST hold the seed text of the brief, as the brief contract formats it, and then a copy of the working-memory render at the moment of the spawn. A later change to the working memory MUST NOT change the seed, because the transcript is append-only.

The thread row and its seed MUST land in one transaction. When the seed write fails, no thread row stays, and the fault MUST return as typed data.

#### Scenario: The seed lands with the thread

- **WHEN** the spawn makes a child for a conversation with a working memory
- **THEN** the child transcript holds one message with the seed text of the brief and the working-memory render
- **AND** the parse of the brief contract gives the brief back from that message

#### Scenario: The seed is frozen at the anchor

- **GIVEN** a spawned child with its seed
- **WHEN** the working memory of the analysis changes afterward
- **THEN** the seed message of the child does not change

#### Scenario: A failed seed removes the child

- **WHEN** the seed write fails after the thread insert
- **THEN** no row of the child exists, and the result is typed data that names the fault
