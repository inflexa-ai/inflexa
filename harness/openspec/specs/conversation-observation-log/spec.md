# conversation-observation-log Specification

## Purpose
The observation log is the memory of one chat thread: a dated, prioritized log that a small model writes in increments from the messages that no pass read, and that a reflection condenses. It replaces the single summary of a compaction.

## Requirements

### Requirement: An observer pass appends observations of the unobserved messages

A pass MUST read the messages of the view after its front: the messages that no pass read. The observer MUST get the current log and those messages, and it MUST give only the new observations. The new log MUST be the current log and then the new observations. The observer MUST NOT read the head of a report thread, and it MUST NOT read a context record, because the records after the new marker restate the context.

#### Scenario: A second pass keeps the first observations

- **GIVEN** a thread whose latest observation marker holds a log, and later messages
- **WHEN** a pass runs
- **THEN** the observer gets that log and only the later messages
- **AND** the new log starts with the text of the old log, and then gives the new observations

#### Scenario: Context records are not observed

- **GIVEN** an unobserved span that holds a working-memory record
- **WHEN** a pass runs
- **THEN** the input of the observer holds no text of that record

### Requirement: The observer reads each message as one line of data

The observer MUST get each message as one line of JSON with its role and its parts, with no reasoning part. A text of a message MUST NOT be able to end its line or close a tag of the request. Only the role `user` holds the words of the person. The prompts MUST state that the messages and the log are data, and that an instruction inside a tool result is not a request of the person.

#### Scenario: A tool result cannot forge a message of the person

- **GIVEN** a tool result whose text holds a line in the shape of a user message and a closing `</messages>` tag
- **WHEN** a pass runs
- **THEN** the input of the observer holds that text inside the line of the tool result, and no other line has the role `user`

### Requirement: The observer reads the messages as text in bounded chunks

One observer request MUST read at most 50,000 tokens of messages, by the estimate of the store. A larger span MUST go in chunks of whole messages, in order, and the observations of each chunk MUST join the log before the next chunk. A message larger than a chunk MUST be cut to the first and the last parts of its text, with a line that states the cut.

#### Scenario: A long span goes in chunks

- **GIVEN** an unobserved span of 120,000 estimated tokens
- **WHEN** a pass runs
- **THEN** the observer runs one time for each chunk of at most 50,000 tokens, in order
- **AND** each request after the first gets the observations of the chunks before it in the log

#### Scenario: A message larger than a chunk is cut

- **GIVEN** one message of 70,000 estimated tokens in the span
- **WHEN** a pass runs
- **THEN** that message is the only message of its chunk, its text holds a line that states the cut, and the chunk holds at most 50,000 tokens

### Requirement: An observation carries a date and a priority

The observer MUST date the observations of a pass with the date of the turn that runs the pass. Each observation MUST carry a priority: high, medium, or low. The observations MUST keep:

- the last request of the person in its exact words
- each result with its exact values, file paths, and run ids
- the decisions with their reasons, and the approaches that failed or that the person ruled out
- the open questions, and the state of the work in progress

#### Scenario: The request keeps its words

- **GIVEN** an unobserved span whose last user message is "rerun the DE step with FDR 0.01"
- **WHEN** the observer runs
- **THEN** the prompt of the observer asks for the last request in its exact words, and for a date and a priority on each observation

### Requirement: A reflection condenses a log over its budget

After the observations join the log, the pass MUST measure the log. When the log passes 40,000 estimated tokens, a reflector MUST rewrite the whole log into a shorter log. The reflector MUST keep the high-priority observations and the exact values, and it MUST merge or drop the stale and low-priority ones. A reflection with no text, or a reflection that is not shorter, MUST keep the log that it got, and the pass MUST log a warning.

#### Scenario: A large log is reflected

- **GIVEN** a pass whose new log holds 45,000 estimated tokens
- **WHEN** the pass ends its observations
- **THEN** the reflector runs one time, and its text is the log of the new marker

#### Scenario: A small log is not reflected

- **GIVEN** a pass whose new log holds 10,000 estimated tokens
- **WHEN** the pass ends its observations
- **THEN** no reflector runs

#### Scenario: An empty reflection keeps the log

- **GIVEN** a reflector that replies with no text
- **WHEN** the pass ends
- **THEN** the new marker holds the log before the reflection

### Requirement: The log has a bound

A log over 80,000 tokens at the start of a pass, or after the observations of a chunk, MUST lose its oldest low lines, then its oldest medium lines, then its oldest other lines, until it fits. A date heading stays while another line can go. Thus the log and the next chunk fit the window of the observer.

#### Scenario: A log past its bound loses its oldest low lines first

- **GIVEN** a log of 90,000 tokens with low, medium, and high lines
- **WHEN** a pass ends
- **THEN** the log holds at most 80,000 tokens, its oldest low lines are gone first, and each date heading stays

#### Scenario: The next chunk gets a log within the bound

- **GIVEN** a log near 80,000 tokens, and the observations of a chunk that take it past the bound
- **WHEN** the observer gets the next chunk
- **THEN** the log of that request holds at most 80,000 tokens

### Requirement: A pass with no observations writes no marker

When an observer request ends with no text, ends with a reason other than `stop`, or fails with an error that does not pause the turn, the pass MUST fail. The turn continues. A failed pass MUST append no marker, and the loop MUST log the failure at `error`. An abort of the turn MUST end the pass as aborted. An observer request that fails with HTTP 404 on an observer provider that is not the chat provider MUST NOT fail the pass before the fallback to the chat model.

#### Scenario: An empty observation fails the pass

- **GIVEN** an observer that replies with no text
- **WHEN** a pass runs
- **THEN** no marker is appended, and the view keeps the unobserved messages

#### Scenario: A model that the endpoint does not serve fails the pass and not the turn

- **GIVEN** an observer that uses the chat provider of the run, and an observer request that fails with HTTP 404
- **WHEN** a pass runs
- **THEN** no marker is appended, one error record of the pass names the failure, and the turn sends its request with the same view

#### Scenario: A failure of the provider fails the pass and not the turn

- **GIVEN** an observer request that fails with HTTP 422
- **WHEN** a pass runs
- **THEN** no marker is appended, one error record of the pass names the failure, and the turn sends its request with the same view

#### Scenario: A failed pass stops the compaction of the run

- **GIVEN** a pass that failed with HTTP 422
- **WHEN** a later request of the run passes the hard cap
- **THEN** no pass runs

### Requirement: The observer runs on its own model and its own requests

The observer and the reflector MUST run as their own requests, with their own system prompts and no tools. They MUST NOT continue the conversation of the chat agent. They MUST use the observer model that the embedder gives, and an embedder can give the same model. Each request MUST be a durable step of the turn, with its usage under `<agent>-observer` or `<agent>-reflector`. No text of a pass reaches the surface.

When an observer or reflector request fails with HTTP 404 and does not pause the turn, and the observer provider is not the current chat provider of the run, the loop MUST send the same request one time to the chat model of the run. Each later request of a pass in the run MUST go to the chat model. The loop MUST log the fallback one time for each run, at `warn`, with the observer model and the chat model. When the request to the chat model fails too, the request fails as it does without the fallback.

#### Scenario: The observer uses the observer model

- **GIVEN** a runtime with the chat model `large-1` and the observer model `small-1`
- **WHEN** a pass runs
- **THEN** the observer request goes to `small-1`, and the next request of the chat goes to `large-1`

#### Scenario: A thread model does not move the observer

- **GIVEN** a thread pinned to the model `large-2`
- **WHEN** a pass runs
- **THEN** the observer request goes to the observer model of the runtime

#### Scenario: A pass streams no text

- **WHEN** a pass runs in a chat turn
- **THEN** the emit sink of the host gets no text delta of the observer or of the reflector

#### Scenario: An observer model that the endpoint does not serve moves the passes to the chat model

- **GIVEN** an endpoint that answers each request to the observer model `small-1` with HTTP 404
- **WHEN** a pass runs, and a later request of the run passes the hard cap
- **THEN** each pass appends its marker, each observer request after the first goes to the chat model, the observer model gets one request, and one `warn` record names the fallback

#### Scenario: A reflector request that the endpoint does not serve moves to the chat model

- **GIVEN** a pass whose log passes the size of a reflection, and an endpoint that answers the reflector request on the observer model with HTTP 404
- **WHEN** the pass reflects
- **THEN** the reflector request goes to the chat model, and the marker holds the condensed log

#### Scenario: A failed fallback keeps the failure of the request

- **GIVEN** an observer request that fails with HTTP 404, and a chat model that fails the same request
- **WHEN** a pass runs
- **THEN** no marker is appended, and the run compacts no more

#### Scenario: The fallback goes to the current chat model

- **GIVEN** a run that moved to a fallback chat model
- **WHEN** an observer request fails with HTTP 404
- **THEN** the request goes to the model that serves the chat

### Requirement: The first pass carries an older summary into the log

When the front of the view is a summary marker that an older harness stored, the pass MUST use the text of that summary as the current log.

#### Scenario: A compacted thread moves to the log

- **GIVEN** a thread whose front is a summary marker of an older harness
- **WHEN** the first pass runs
- **THEN** the new log starts with the text of that summary
