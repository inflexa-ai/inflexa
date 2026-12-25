# Delta: chat-turn

## MODIFIED Requirements

### Requirement: Live stream and stored display carry structured user references

When a person attached `references` to a user message, its `message-start` event, live `ChatMessage`, and stored `ConversationDisplayMetadata` MUST carry the sanitized array of the attached references. The `view` of the app MUST NOT be in it. Storage and replay MUST round-trip `references` losslessly without duplicating them into the message text parts.

#### Scenario: User message references round-trip through live frames and stored display

- **GIVEN** a turn opened with `userInput: "Compare"` and `references: [{ kind: "step", runId: "r-1", stepId: "T1S1" }]`
- **WHEN** the turn runs and the thread transcript is replayed
- **THEN** the live `message-start` frame and the replayed user `ChatMessage` both carry `references: [{ kind: "step", runId: "r-1", stepId: "T1S1" }]`
- **AND** the user message's `parts` contain only the text `"Compare"`
