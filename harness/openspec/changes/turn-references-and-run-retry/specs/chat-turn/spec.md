# chat-turn Delta Specification

## ADDED Requirements

### Requirement: A chat turn accepts typed references apart from user text

`ChatTurns.open`, `prepareChatTurn`, and in-process turn helpers MUST accept optional `references: readonly TurnReference[]` (`file` with optional `selection` of `columns`/`rows`/`scope`, `run`, `step`, or `finding`). Invalid or over-bounded references (over 32 items, empty/overlong strings, or `from > to` ranges) MUST be refused with `{ kind: "invalid_references", reason }` before writing any thread or inbox row.

#### Scenario: Invalid references are refused before any write

- **GIVEN** a host calling `ChatTurns.open` with a `file` reference whose `selection` has `from > to` or more than 32 references
- **WHEN** the open runs
- **THEN** the result is `{ kind: "invalid_references" }` with a reason
- **AND** no thread row and no inbox row is written

### Requirement: Reference fields are validated and sanitized without collapsing target identities

Identity fields (`path`, `runId`, `stepId`, `findingId`, `columns`) MUST be rejected with `invalid_references` when they contain control characters, newlines, or secret patterns. Display fields (`label`, `scope`) MUST be Unicode-normalized, collapsed to single spaces, and secret-redacted, refusing values that become empty. Idempotent resends of `ChatTurns.open` MUST match on `(threadId, text, references)` and return `message_id_in_use` on mismatch.

#### Scenario: A resend with different references is refused

- **GIVEN** an open with `messageId: "m-1"`, `userInput: "check this"`, and a `file` reference `a.csv`
- **WHEN** the host opens again with `messageId: "m-1"`, `userInput: "check this"`, and a `file` reference `b.csv`
- **THEN** the result is `{ kind: "message_id_in_use" }`

#### Scenario: Identity field with control character or secret is rejected while display label is sanitized

- **GIVEN** a `file` reference whose `path` contains a newline or secret pattern
- **WHEN** validated at open
- **THEN** the open is refused with `{ kind: "invalid_references" }`
- **AND** a `file` reference with a valid `path` and a `label` containing a newline and an API key is accepted with the newline collapsed and the key redacted

### Requirement: Typed references are delivered as structured context, not user prose

When a user message carries non-empty `references`, the harness MUST emit a synthetic `"turn-references"` context record immediately after the user message, for fresh turns, queued mid-turn takes, and wake turns. The user message itself MUST contain only sanitized `userInput`. Unlike thread-level records, `"turn-references"` MUST NOT be hash-deduplicated across turns, opens no turn, and does not appear as display prose.

#### Scenario: Fresh turn delivers references as a structured context record

- **GIVEN** a host opening a turn with `userInput: "Explain these outliers"` and a `file` reference with selected columns `["log2FoldChange", "padj"]` and rows `[{ from: 1, to: 10 }]`
- **WHEN** the model receives the turn messages
- **THEN** the user message content is `"Explain these outliers"` only
- **AND** the immediately following message is a synthetic `turn-references` context record starting with `[Attached References]` that includes the file path, columns, and row range

#### Scenario: Repeating the same reference on a later turn still attaches it

- **GIVEN** a thread where turn 1 attached `{ kind: "run", runId: "run-1" }`
- **WHEN** turn 2 attaches `{ kind: "run", runId: "run-1" }` again
- **THEN** turn 2's model input still includes a `turn-references` context record for `run-1`

#### Scenario: Queued message and wake turn preserve references

- **GIVEN** a `user.message` inbox item carrying a `finding` reference taken mid-turn or by a wake turn
- **WHEN** the turn prepares messages for the model and records display metadata
- **THEN** the model receives the user message text followed immediately by its `turn-references` context record
- **AND** the live `message-start` frame and replayed display message carry the `references` array

### Requirement: Live stream and stored display carry structured user references

When a user message carries non-empty `references`, its `message-start` event, live `ChatMessage`, and stored `ConversationDisplayMetadata` MUST carry the sanitized `references` array. Storage and replay MUST round-trip `references` losslessly without duplicating them into the message text parts.

#### Scenario: User message references round-trip through live frames and stored display

- **GIVEN** a turn opened with `userInput: "Compare"` and `references: [{ kind: "step", runId: "r-1", stepId: "T1S1" }]`
- **WHEN** the turn runs and the thread transcript is replayed
- **THEN** the live `message-start` frame and the replayed user `ChatMessage` both carry `references: [{ kind: "step", runId: "r-1", stepId: "T1S1" }]`
- **AND** the user message's `parts` contain only the text `"Compare"`
