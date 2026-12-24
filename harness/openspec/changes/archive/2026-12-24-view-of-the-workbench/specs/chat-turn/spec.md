# chat-turn Specification

## MODIFIED Requirements

### Requirement: A chat turn accepts typed references apart from user text

`ChatTurns.open`, `prepareChatTurn`, and in-process turn helpers MUST accept optional `references: readonly TurnReference[]` (`file` with optional `selection` of `columns`/`rows`/`scope`, `run`, `step`, `finding`, `quote`, or `view`). Invalid or over-bounded references (over 32 items beside the view, empty/overlong strings, or `from > to` ranges) MUST be refused with `{ kind: "invalid_references", reason }` before writing any thread or inbox row. A reference of an unknown kind MUST be ignored, at the open and in each read of a stored message, because an app can be newer than its host. A `view` MUST NOT refuse the message.

#### Scenario: Invalid references are refused before any write

- **GIVEN** a host calling `ChatTurns.open` with a `file` reference whose `selection` has `from > to` or more than 32 references
- **WHEN** the open runs
- **THEN** the result is `{ kind: "invalid_references" }` with a reason
- **AND** no thread row and no inbox row is written

#### Scenario: A reference of an unknown kind

- **GIVEN** a host calling `ChatTurns.open` with a `run` reference and a reference of a kind that the harness does not know
- **WHEN** the open runs
- **THEN** the turn starts with the `run` reference alone

### Requirement: Reference fields are validated and sanitized without collapsing target identities

Identity fields (`path`, `runId`, `stepId`, `findingId`, `columns`) of an attached reference MUST be rejected with `invalid_references` when they contain control characters, newlines, or secret patterns. Display fields (`label`, `scope`) MUST be Unicode-normalized, collapsed to single spaces, and secret-redacted, refusing values that become empty. Idempotent resends of `ChatTurns.open` MUST match on `(threadId, text, references)` and return `message_id_in_use` on mismatch. The `view` MUST NOT count in this comparison, and the view of the first send stays.

#### Scenario: A resend with different references is refused

- **GIVEN** an open with `messageId: "m-1"`, `userInput: "check this"`, and a `file` reference `a.csv`
- **WHEN** the host opens again with `messageId: "m-1"`, `userInput: "check this"`, and a `file` reference `b.csv`
- **THEN** the result is `{ kind: "message_id_in_use" }`

#### Scenario: A resend after the person moved in the app

- **GIVEN** an open with `messageId: "m-1"` and a view of a chart
- **WHEN** the host opens again with the same message and a view of a plan
- **THEN** the answer is the one of the first open

#### Scenario: Identity field with control character or secret is rejected while display label is sanitized

- **GIVEN** a `file` reference whose `path` contains a newline or secret pattern
- **WHEN** validated at open
- **THEN** the open is refused with `{ kind: "invalid_references" }`
- **AND** a `file` reference with a valid `path` and a `label` containing a newline and an API key is accepted with the newline collapsed and the key redacted
