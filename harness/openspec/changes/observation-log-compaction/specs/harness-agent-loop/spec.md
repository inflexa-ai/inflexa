# Spec Delta

## MODIFIED Requirements

### Requirement: The conversation is append-only

The loop MUST NOT edit, remove, or reorder a message that it sent. Each request of one conversation MUST send the same system prompt and the same declared tools in the same order. The tool choice and the reasoning effort MUST also stay the same. A conversation holds the requests of the run, of a salvage, and of each follow-up request. A pass of the observation log is not a request of the conversation.

#### Scenario: Each request keeps the prefix of the request before it

- **GIVEN** a run with three model requests
- **WHEN** the requests are compared
- **THEN** each request starts with the system prompt, the tools, and the messages of the request before it, byte for byte

#### Scenario: A follow-up request keeps the declared tools

- **WHEN** a caller continues a finished conversation with a follow-up request whose policy lets one tool run
- **THEN** the request declares each tool of the agent, and the tool choice is unchanged

### Requirement: The loop compacts a conversation that passes its budget

With a compaction policy, the loop MUST compare the input tokens of the latest request with the hard cap of the policy before each request of the task. When the figure passes the hard cap, the loop MUST run a pass of the observation log (see the conversation-observation-log capability) before it sends the request. Each request then sends the view from the latest marker. With no figure, the loop runs no pass.

#### Scenario: A long turn compacts between two rounds

- **GIVEN** a chat turn whose latest request reported more input tokens than the hard cap
- **WHEN** the next request is due
- **THEN** the loop runs a pass first, and the request sends the new view

#### Scenario: No compaction in a follow-up request

- **WHEN** the latest figure passes the hard cap during a follow-up request
- **THEN** the loop runs no pass

### Requirement: The loop reports each compaction as a data part

The loop MUST emit a `data-compaction` part with the status `running` before a pass. Then it MUST emit `done` or `failed` under the same id. Each part gives the trigger (`turn-start` or `mid-turn`) and the input tokens before. The terminal part also gives the duration.

#### Scenario: One compaction gives two parts

- **WHEN** a pass ends with a marker
- **THEN** the surface gets a `running` part and a `done` part with the same id

### Requirement: A turn compacts before its input joins the conversation

Before the loop appends the input of a turn, it MUST run a pass when one of these is true:

- the policy marks the start of the turn as cold, and the unobserved messages hold at least 30,000 estimated tokens
- the latest figure passes the hard cap

After a marker, the input joins with no context record. An abort during this pass ends the run with `aborted`, and the input does not join.

#### Scenario: A turn starts after a compaction

- **GIVEN** a thread whose last request passed the hard cap
- **WHEN** the user sends a message
- **THEN** the loop runs a pass, then appends the message, then sends the first request

#### Scenario: A cold turn start observes a large tail

- **GIVEN** a cold turn start, and unobserved messages of 40,000 estimated tokens
- **WHEN** the user sends a message
- **THEN** the loop runs a pass with the trigger `turn-start` before the message joins

#### Scenario: A warm turn start does not compact

- **GIVEN** a turn start that is not cold, and a latest figure of 120,000 tokens under a hard cap of 180,000
- **WHEN** the user sends a message
- **THEN** no pass runs

#### Scenario: A cold turn start with a small tail does not compact

- **GIVEN** a cold turn start, and unobserved messages of 5,000 estimated tokens
- **WHEN** the user sends a message
- **THEN** no pass runs

## ADDED Requirements

### Requirement: A pass appends an observation marker and the context records

After a pass gives a log, the loop MUST append an observation marker with the full log, and then the context records of the policy for the new view. The next request MUST send the head, the marker, the records, and the messages after them. The loop MUST give the marker round to the round sink.

#### Scenario: The view starts at the new marker

- **WHEN** a pass gives a log
- **THEN** the transcript holds the marker and the records, and the next request holds no message that a pass read

### Requirement: A failed pass stops the passes of the run

When a pass fails, the loop MUST append no marker, and it MUST run no more pass in the run. When the first figure after a marker still passes the hard cap, the loop MUST log a warning and run no more pass in the run. The run continues with the same view.

#### Scenario: A refused observer leaves the view

- **WHEN** the provider refuses the observer request with 413
- **THEN** the run continues with the same view, and one error record gives the status

## REMOVED Requirements

### Requirement: A compaction is an exchange in the same conversation

**Reason**: A compaction is now a pass of the observation log on its own model and its own requests.
**Migration**: The view rule skips the stored messages of an older exchange.

### Requirement: A compaction with no summary changes nothing

**Reason**: Replaced by "A failed pass stops the passes of the run".
**Migration**: None.
