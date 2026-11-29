# Spec Delta

## MODIFIED Requirements

### Requirement: applyChatFrame applies one frame to the messages of a live turn

The harness MUST export `applyChatFrame(messages, frame, assistantId)`. The function MUST give a new message list and the end signal of the turn. It MUST NOT change the list that it gets. It MUST obey these rules:

- A frame whose `source.callPath` has more than one entry comes from a sub-agent, and it changes nothing. The root agent of a chat turn has the call path `[agent.id]`.
- A `text-delta` adds its text to the last part if that part is text. If the last part is not text, the frame adds a text part.
- A `text-superseded` removes the last `length` UTF-16 code units of the text of the assistant message. It takes them from the last text part first, and then from the text parts before it. When the text holds fewer units, the frame removes all of the text. A text part keeps its position when it becomes empty. The frame changes no other part, and it does not end the turn.
- A `tool-started` adds a tool-call part with no outcome. The part holds the `input` when the frame has one.
- A `tool-finished` sets the outcome on the tool-call part with the same call id. It also sets the detail, `durationMs`, `input`, `result`, and `error` when the frame has them. If no part has that call id, the frame adds a tool-call part with the outcome and these fields. An outcome `backgrounded` sets the id of the background call on the part.
- A `data-*` part goes at the end. A part of a type that the registry marks `reconciling` replaces the part with the same type and id, in the position of that part.
- The source of a `data-*` frame MUST NOT go into the part.
- An `iteration` changes nothing, and it does not end the turn.
- A `message-start` of the assistant changes nothing, and it does not end the turn. It does not make a part.
- A `message-start` of the user adds the user message `{ id: messageId, role: "user", parts: [{ type: "text", text }] }` at the end, when no message has that id. When a message has that id, the frame changes nothing. The frame does not end the turn. When the assistant message of the turn already holds a part, the frame closes it. The later frames of the turn go into a new assistant message. That message gets the id of the next assistant `message-start`.
- A `finish` ends the turn. It puts `turnUsage` on the last assistant message when the frame has one.
- An `error` ends the turn with the error.

#### Scenario: A frame of a sub-agent changes nothing

- **GIVEN** the frames of a sub-agent: an iteration, a tool call, a `data-presentation` part, and a `finish`
- **WHEN** `applyChatFrame` applies them
- **THEN** the messages do not change, and the turn does not end

#### Scenario: A finished call shows its duration

- **GIVEN** a `tool-started` frame and a `tool-finished` frame with `durationMs` 420 for the same call
- **WHEN** `applyChatFrame` applies them
- **THEN** the message holds one tool-call part with the outcome and `durationMs` 420

#### Scenario: A finished call shows its input and its result

- **GIVEN** a `tool-started` frame with an `input`, and a `tool-finished` frame with the same `input` and a `result` for the same call
- **WHEN** `applyChatFrame` applies them
- **THEN** the message holds one tool-call part with the outcome, the `input`, and the `result`

#### Scenario: A finished call with no start stays

- **GIVEN** a `tool-finished` frame with the outcome `error`, and no `tool-started` frame for that call
- **WHEN** `applyChatFrame` applies it
- **THEN** the message holds a tool-call part with the outcome `error`

#### Scenario: An iteration frame makes no part

- **WHEN** `applyChatFrame` applies an `iteration` frame with the source of the root agent
- **THEN** the messages do not change, and the turn does not end

#### Scenario: A message-start frame makes no part

- **WHEN** `applyChatFrame` applies a `message-start` frame of the assistant with the source of the root agent
- **THEN** the messages do not change, and the turn does not end

#### Scenario: A user message-start frame adds the user message

- **GIVEN** an empty message list
- **WHEN** `applyChatFrame` applies a `message-start` frame of the user with the text `Compare the groups.`, and then a `text-delta` of the reply
- **THEN** the first message is the user message with the id of the frame and one text part `Compare the groups.`
- **AND** the reply comes after it, and the turn does not end

#### Scenario: A user message-start frame keeps a message with the same id

- **GIVEN** a message list that holds a user message with the id of the frame
- **WHEN** `applyChatFrame` applies the `message-start` frame of the user
- **THEN** the messages do not change

#### Scenario: A superseded text leaves the message

- **GIVEN** an assistant message that holds a tool-call part and then the text `Hello wor`
- **WHEN** `applyChatFrame` applies a `text-superseded` frame with `length` 9, and then a `text-delta` with the text `Hello world.`
- **THEN** the message holds the tool-call part and then one text part `Hello world.`
- **AND** the turn does not end

#### Scenario: A mid-turn user message closes the reply before it

- **GIVEN** an assistant message with a tool-call part, then a user `message-start` frame, then an assistant `message-start` frame and a `text-delta`
- **WHEN** `applyChatFrame` applies them
- **THEN** the list holds the first assistant message, then the user message, then a second assistant message with the text
- **AND** the text is not in the first assistant message

#### Scenario: A backgrounded call carries its id

- **GIVEN** a `tool-started` frame and a `tool-finished` frame with the outcome `backgrounded` and a background-call id
- **WHEN** `applyChatFrame` applies them
- **THEN** the tool-call part carries the outcome `backgrounded` and the id of the background call
