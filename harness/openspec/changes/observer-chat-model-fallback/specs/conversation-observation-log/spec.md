## MODIFIED Requirements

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
