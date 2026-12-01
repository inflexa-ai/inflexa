## MODIFIED Requirements

### Requirement: A policy refusal limits the calls that run

A caller MUST be able to limit the calls that run. A mask names the tools that can run for a request. A budget limits the calls of one tool in a run. A guard refuses repeated calls. A refused call MUST get a result that gives the reason, and its tool MUST NOT run. The declared tools MUST NOT change, and the run continues. A call in the same round counts against a budget.

#### Scenario: A masked call is refused

- **GIVEN** a request whose mask lets only `submit` run
- **WHEN** the model calls `pubmed`
- **THEN** the call gets a refusal result with the reason, `pubmed` does not run, and the run continues

#### Scenario: A budget counts the calls of one round

- **GIVEN** a budget of 3 calls of `literature_reviewer`, and 2 earlier calls in the run
- **WHEN** one model reply calls `literature_reviewer` two times
- **THEN** the first call runs and the second call gets a refusal result

#### Scenario: A refusal reports an error outcome

- **WHEN** a policy refuses a call
- **THEN** its `tool-finished` event reports the outcome `error`

### Requirement: A sub-agent runs under a child session

A tool that runs a sub-agent MUST run it under a child session. The agent id of that session is the sub-agent, and its call path extends the call path of the caller. The session of the caller does not change. The messages of the sub-agent are not stored with the turn.

#### Scenario: The events of a sub-agent carry its call path

- **WHEN** the planner runs inside a call of `start_agent`
- **THEN** each event of the planner carries the call path of the conversation agent, then the planner
