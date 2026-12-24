## ADDED Requirements

### Requirement: A message to a run carries the mark of its person

When a turn of a chat sends to a run agent, during the run or after it, the item MUST carry `person` with `messageId`, `userId`, and `at`. The harness MUST copy them from the last message of a person that the turn took. `userId` is the person of the session of the turn, and `at` is the time at which the message arrived in the chat. A turn that took no message of a person MUST give no mark. No tool input can set the mark, and the text that a model gets MUST NOT hold it.

#### Scenario: A person guides a run through the chat

- **GIVEN** a running run, and a person who writes "make the cutoff looser, my boss wants more genes" in a chat
- **WHEN** the agent of the chat sends "Use FDR 0.1 for the enrichment." to the run agent
- **THEN** the item of the run agent carries the id of the message, the id of the person, and the time of the message
- **AND** the run agent does not see the mark

#### Scenario: A notification causes the send

- **GIVEN** a wake turn of a chat that took only a notification
- **WHEN** the agent of the chat sends a message to a run agent
- **THEN** the item carries no mark

#### Scenario: A question after the run

- **GIVEN** a run that ended
- **WHEN** a person asks the chat about it, and the agent of the chat sends the question to the run agent
- **THEN** the item carries the mark of the message

### Requirement: The text of a person stays out of a message to a run

The harness MUST NOT put the text of the message of a person into the item of a run, thus only the words of the agent of the chat reach the run. Two texts of a person go to the shared work on purpose, and this rule does not apply to them:

- the answer to a question of a run
- the request of a plan or of an ad hoc run

#### Scenario: The words of the person stay in the chat

- **GIVEN** a person who writes "make the cutoff looser, my boss wants more genes" in a chat
- **WHEN** the agent of the chat sends "Use FDR 0.1 for the enrichment." to the run agent
- **THEN** no item of the run holds the words of the person

### Requirement: A host reads the messages of persons to a run

`CoreRuntime.runs.personMessagesOf(runId)` MUST give `{ messageId, userId, at }` for each message of a person that reached the run agent of the run, in the order of `at`, and in the order of `messageId` for equal times. A run with more than 500 such messages MUST give the newest 500. Two sends for one message MUST give one entry. A run with no such message, and a run with no run agent, MUST give an empty list. The harness does not check the access of the caller, the same as for the decisions of a run.

#### Scenario: Two messages and one repeated send

- **GIVEN** a run whose run agent got two items for a first message and one item for a second message
- **WHEN** a host reads the messages of persons to the run
- **THEN** it gets two entries, the first message first

#### Scenario: More messages than the limit

- **GIVEN** a run whose run agent got 501 messages of persons
- **WHEN** a host reads the messages of persons to the run
- **THEN** it gets the newest 500, the oldest of them first
