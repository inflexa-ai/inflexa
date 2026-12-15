# Spec Delta

## MODIFIED Requirements

### Requirement: A turn stores its opening before the first model request

Before the first model request of a turn, the turn MUST write its opening in one transaction. The opening holds the turn-start marker, the user message when the turn has one, and each context record that the loop sent with it. The same transaction MUST add the turn record with the status `open`. When that write fails, the next write of the turn stores the opening first.

The turn MUST NOT write the opening before the run. It MUST give the loop the user message and its context records as `turnInput` (see the harness-agent-loop capability). The round sink gets them as one round, directly before the first request. Thus the stored thread holds each message in the order that the harness sent it.

A turn with the origin `notification` has no user message. Its opening holds the turn-start marker, the items that started it, and the context records.

A turn-start pass comes before the opening. After a turn-start marker, the opening holds the user message and no context record, because the records after the marker restate the context. When the pass fails, the opening keeps its context records. A mid-turn pass before the first request comes directly after the opening.

A turn that ends before the loop sent its user message MUST store no user message and no turn record. An abort or a throw during the turn-start pass ends a turn at that point. The result then carries `opened: false`.

The row of the user message carries the author of the turn and the display projection of the user message. A context record has no display projection.

#### Scenario: The opening lands before the model answers

- **GIVEN** a provider that reads the stored rows of the thread at its first call
- **WHEN** a turn runs
- **THEN** the rows end with the user message and the context records of the turn, and the turn record is `open`

#### Scenario: The opening carries the author

- **GIVEN** a turn with an author
- **WHEN** the thread is read back
- **THEN** the row of the user message carries the author, and no context record carries it

#### Scenario: A turn-start compaction comes before the opening

- **GIVEN** a `conversation` thread whose last reply carries input tokens over the hard cap, and an observer that gives observations
- **WHEN** a turn runs
- **THEN** the thread holds the observation marker and its records, and then the user message, in this order
- **AND** the turn record starts at the user message

#### Scenario: A mid-turn compaction request comes after the opening

- **GIVEN** a `report` thread whose last reply carries input tokens under the hard cap, and a first round whose request passes the hard cap
- **WHEN** the turn sends its second model request
- **THEN** the store holds the opening and the first round before the observation marker, and the request starts with the seed and then the marker

#### Scenario: A turn that ends in the turn-start compaction stores no opening

- **GIVEN** a turn whose signal aborts during the turn-start pass
- **WHEN** the turn ends
- **THEN** the thread holds no marker and no user message of the turn
- **AND** no turn record exists for the turn, and the result carries `opened: false`

#### Scenario: A wake turn opens with no user message

- **GIVEN** a `call.done` item that starts a turn on a free thread
- **WHEN** the turn stores its opening
- **THEN** the rows hold the turn-start marker with the origin `notification`, the item as a synthetic message, and no user row
- **AND** the turn record is `open`

### Requirement: The turn stores each round when it completes

The turn MUST give `runLoop` a round sink. For each round, the sink MUST store the messages of the round and the display projection of the round in one transaction. The display projection holds the parts that the frames of the round in the stream of the turn carry. The round of a pass obeys its own rule (see "The chat turn stores each compaction round").

The display projection MUST keep the order of those frames in the stream. A text that streams before a tool call MUST come before the part of that call. A text after the call MUST come after it. The turn workflow, a turn workflow that recovers from its checkpoints, and the turn in the process of a test MUST give the same order.

The text of a model call that failed after its first output part stays in the conversation as an interrupted reply (see work-pause). The display projection MUST keep that text before the text of the request that continues the reply. A turn workflow that recovers from its checkpoints MUST give the same projection.

A store fault MUST NOT stop the turn. The turn keeps the rows of the failed write. The next write of the turn stores them first, in its transaction and in order. Thus a row never lands before an earlier row of its turn.

The result MUST carry `opened`, which is true when the opening landed. It MUST carry the store error when rows of the turn did not land by the close.

A host MUST NOT append a record of its own to a thread while a turn of that thread is `open`. Such a record would land between two rounds, and the stored order would then differ from the sent order.

#### Scenario: A long turn keeps its rounds after a failure

- **GIVEN** a turn whose provider answers two rounds with tool calls and then fails with HTTP 401
- **WHEN** the turn ends
- **THEN** the thread holds the opening, the two rounds, and the failure note, in this order

#### Scenario: A store fault is written again with the next round

- **GIVEN** a turn whose store refuses the write of its first round one time
- **WHEN** the second round completes
- **THEN** one transaction stores the first round and then the second round, and the result carries no store error

#### Scenario: An opening that never lands is reported

- **GIVEN** a store that refuses each write of the turn
- **WHEN** the turn ends
- **THEN** the result carries `opened: false` and the store error

#### Scenario: A compaction stores two rounds

- **GIVEN** a turn whose root loop runs a pass between two rounds
- **WHEN** the turn ends
- **THEN** the thread holds the first round, the marker with its records, and the second round, in this order

#### Scenario: A replayed round keeps its display parts

- **GIVEN** a round whose tool step completed before a crash
- **WHEN** the turn recovers and stores the round
- **THEN** the display projection of the round holds the tool part of that step

#### Scenario: The stored turn keeps the order of the stream

- **GIVEN** a turn workflow whose model streams a text, then calls a tool, and then streams a second text
- **WHEN** the turn ends and a host replays the stored turn
- **THEN** the assistant message holds the first text, the part of the tool call, and the second text, in this order
- **AND** the frames of the stream of the turn give the same order

#### Scenario: A recovered turn keeps the order of the stream

- **GIVEN** a turn workflow whose model streams a text, then calls a tool, and then streams a second text
- **AND** the process of the turn stops after the tool step
- **WHEN** the turn recovers from its checkpoints and ends
- **THEN** the replay of the stored turn holds the first text, the part of the tool call, and the second text, in this order
- **AND** the tool step does not run again

#### Scenario: The turn in the process of a test keeps the same order

- **GIVEN** a turn in the process of a test whose model streams a text, then calls a tool, and then streams a second text
- **WHEN** the turn ends and a host replays the stored turn
- **THEN** the assistant message holds the first text, the part of the tool call, and the second text, in this order

#### Scenario: A failed attempt of a model call retries as a whole

- **GIVEN** a turn workflow whose provider retries a request, and whose first attempt fails with a retryable error before its first output part
- **WHEN** the retry gives a complete reply and the turn ends
- **THEN** the stream of the turn and the stored turn hold only the text of the retry
- **AND** the turn does not pause

#### Scenario: A failure after a text keeps the text before the continuation

- **GIVEN** a turn workflow whose model call fails with a retryable error after a text
- **WHEN** the pause sends the request again, the model continues the reply, and the turn ends
- **THEN** the stream of the turn and the stored turn hold the text of the failed call, and then the text of the continuation
- **AND** the stored assistant message holds the two texts in this order

## ADDED Requirements

### Requirement: The root loop of a chat turn compacts through the observation log

The chat turn MUST give the root loop a compaction policy when the agent of the thread declares compaction rules, `AgentDefinition.compaction`. The hard cap MUST come from those rules, and the chat turn MUST NOT take a cap from the host. An agent with no rules gets no policy, and its conversation never compacts. The passes use the observer model of the runtime, and they stream no text delta to the surface. The sub-agent loops of the turn MUST get no policy.

#### Scenario: A small thread does not compact

- **GIVEN** a warm thread whose last reply carries 10,000 input tokens of its request
- **WHEN** a turn runs
- **THEN** no pass runs, and the thread holds no marker

#### Scenario: An agent with no rules does not compact

- **GIVEN** a thread whose agent declares no compaction rules, and whose last reply carries 500,000 input tokens of its request
- **WHEN** a turn runs
- **THEN** the root loop gets no policy, and no pass runs

#### Scenario: The log does not reach the surface

- **GIVEN** a turn whose root loop runs a pass
- **WHEN** the observer replies
- **THEN** the emit sink of the host gets no text delta of the observer

#### Scenario: A sub-agent loop does not compact

- **GIVEN** a turn whose tool runs the planner
- **WHEN** a request of the planner loop reports input tokens over the hard cap of the turn
- **THEN** the planner loop runs no pass

### Requirement: The agents of a chat thread declare a hard cap

The conversation agent MUST declare a hard cap of 180,000 tokens. The report session agent MUST declare a hard cap of 250,000 tokens, because a report session is one long turn that holds page captures. The cap applies to the input tokens that the provider reports for a request. When the provider gives the context window of the model, the cap is the declared cap, but not more than 90% of the window.

#### Scenario: A conversation thread compacts at the turn start by the reported tokens

- **GIVEN** a `conversation` thread whose last reply carries 190,000 input tokens of its request
- **WHEN** a turn runs
- **THEN** a turn-start pass runs before the user message joins the conversation
- **AND** its observation marker carries the trigger `turn-start`
- **AND** the first task request holds the observation marker, the context records, and then the user message

#### Scenario: The window lowers the hard cap

- **GIVEN** a provider with a context window of 100,000 tokens, and a last reply that carries 95,000 input tokens of its request
- **WHEN** a turn runs
- **THEN** a turn-start pass runs, because the hard cap is 90,000 tokens

### Requirement: The context comes back after a marker

After a marker, the turn MUST add a record of each kind that the new view holds no copy of, and of each kind whose hash differs from the latest copy in the new view. Thus each kind comes back: the analysis context when it exists, the run activity, and the working memory on a `conversation` thread. A `report` thread keeps its first turn, the seed, in front of each view, and it gets no working-memory record.

#### Scenario: The working memory follows the marker

- **GIVEN** a `conversation` thread whose working memory holds a constraint
- **WHEN** the root loop sends the request after a marker
- **THEN** the request holds the observation marker and, after it, the context records, and the working-memory record holds the constraint

#### Scenario: A report turn keeps the seed and adds no working-memory record

- **GIVEN** a `report` thread whose root loop runs a pass
- **WHEN** the root loop sends the request after the marker
- **THEN** the request starts with the seed and then the observation marker, and no working-memory record follows the marker

### Requirement: The chat turn stores the round of each pass

The round sink MUST store the round of a pass in one transaction: the marker and its records. The row of the marker MUST carry its divider (see the harness-thread-history capability). The requests of a pass MUST NOT be stored as messages, because they are not requests of the conversation. The display recorder MUST NOT take the text of a marker as the text of a round. Thus the log never shows as a reply, live or after a reload.

#### Scenario: The log is not a reply

- **GIVEN** a turn that runs a pass
- **WHEN** the transcript replay runs
- **THEN** no assistant message of the replay holds the text of the log

#### Scenario: The next turn starts from the log

- **GIVEN** a `conversation` thread whose last turn ran a pass
- **WHEN** the next turn is prepared
- **THEN** its history starts with the observation marker and its records, and then the later rounds

### Requirement: A turn-start pass lands before the opening

The sink MUST write the round of a turn-start pass with `appendTurn`, before the opening, with no turn record, because the turn record, the paged read, and the tail retract read the user message as the first row of a turn. Thus a tail retract of that turn keeps the marker. The rows of a mid-turn pass belong to their turn, and a tail retract removes them with it.

#### Scenario: A reload shows a turn-start divider before the user message

- **GIVEN** a turn that starts with a turn-start pass that gives a marker
- **WHEN** `loadAll` reads the thread and the transcript replay runs
- **THEN** the replay gives the divider, then the user message of the turn, and then its assistant message

#### Scenario: A retract removes the mid-turn compaction of the last turn

- **GIVEN** a thread whose last turn ran a mid-turn pass after an earlier observation marker
- **WHEN** `retractLastTurn` removes the last turn
- **THEN** no row of the new marker remains, and the next turn starts from the earlier observation marker

#### Scenario: A retract keeps the turn-start compaction of the last turn

- **GIVEN** a thread whose last turn started with a turn-start pass that gave a marker
- **WHEN** `retractLastTurn` removes the last turn
- **THEN** the row of the marker remains, and the next turn starts from that marker

### Requirement: A marker starts a new assistant message

After a marker round, the recorder MUST give the later rounds of the turn a new assistant id, and the stream MUST announce the new id before the next event (see the chat-frame-translation capability). Thus the replay gives two assistant messages around the divider, with two different ids.

#### Scenario: A reload shows the divider between two rounds

- **GIVEN** a turn that runs a pass between its first and its second round
- **WHEN** `loadAll` reads the thread and the transcript replay runs
- **THEN** the replay gives the user message, an assistant message, the divider, and an assistant message
- **AND** the two assistant messages carry two different ids

### Requirement: The chat turn decides a cold start from recorded times

A turn start is cold when the time from the last stored row of the thread to the start of the turn passes the TTL of the prompt-cache policy of the turn. A policy `"off"` makes each start cold. A thread with no stored row has no cold start. The preparation of the turn MUST read the time of the last row in its durable step, and the start time MUST come from the input of the turn. Thus a replay of the turn decides the same.

#### Scenario: A return after the TTL is cold

- **GIVEN** a thread whose last row is 2 hours old, and a turn with the 1-hour cache policy
- **WHEN** the turn starts
- **THEN** the policy marks the start as cold

#### Scenario: A return inside the TTL is warm

- **GIVEN** a thread whose last row is 10 minutes old, and a turn with the 1-hour cache policy
- **WHEN** the turn starts
- **THEN** the policy marks the start as not cold

### Requirement: A turn replays its passes

The requests of a pass MUST be durable steps of the turn workflow. A turn that recovers after a pass MUST replay the recorded requests, and it MUST send no request of the pass again. A turn workflow that started before the observation log MUST run with no compaction policy, because its recorded steps hold no pass.

#### Scenario: A turn from before the change runs with no pass

- **GIVEN** a turn workflow that started before the observation log, and a thread over the hard cap
- **WHEN** the turn recovers after the upgrade
- **THEN** the turn runs no pass and no exchange

#### Scenario: A recovered turn does not observe again

- **GIVEN** a turn workflow that ran a turn-start pass and then stopped before its first task request completed
- **WHEN** the turn recovers from its checkpoints and ends
- **THEN** the observer model gets no second request, and the thread holds one observation marker

## REMOVED Requirements

### Requirement: The root loop of a chat turn compacts the conversation

**Reason**: Replaced by "The root loop of a chat turn compacts through the observation log", "The agents of a chat thread declare a hard cap", and "The context comes back after a marker". The exchange, its mask, and its summary request are removed.
**Migration**: None. An older summary marker stays the front of the view until the first pass.

### Requirement: The chat turn stores each compaction round

**Reason**: Replaced by "The chat turn stores the round of each pass", "A turn-start pass lands before the opening", and "A marker starts a new assistant message". A pass stores one round, because its requests are not messages of the conversation.
**Migration**: The view rule skips the stored messages of an older exchange.
