## ADDED Requirements

### Requirement: The ad hoc input carries the title of the run

The ad hoc mode of `execute_analysis` MUST take a required `title`: a short name of the scientific task, of at most 80 characters. Plan mode MUST refuse a `title`. The internal plan MUST take its title from the input, with the whitespace collapsed. The request of the user MUST NOT give the title. The detail of the call names the title.

#### Scenario: The title names the run

- **WHEN** an ad hoc call holds the title `Cluster marker genes` and a long request
- **THEN** the stored internal plan has the title `Cluster marker genes`, and the run shows that title

#### Scenario: An ad hoc call without a title is refused

- **WHEN** an ad hoc call holds a request and no title
- **THEN** the input validation fails, and the loop gives an error tool result to the model

#### Scenario: A plan call with a title is refused

- **WHEN** a plan call holds a `planId` and a title
- **THEN** the input validation fails

## MODIFIED Requirements

### Requirement: Unified analysis tool selects plan or ad hoc execution

The conversation-agent roster MUST expose `execute_analysis` as the sole general analysis launch tool. Its flat
object input MUST contain `mode` plus the fields of that mode: `{ mode: "plan", planId }`, or
`{ mode: "adhoc", request, title, agent?, packages? }`. Plan mode MUST resolve and validate the approved stored plan of
`planId`. Ad hoc mode MUST construct one internal step from `request`. Both modes MUST return a `runId` after an
asynchronous launch. They MUST leave the retrieval of the result to the run-inspection tools.

#### Scenario: Approved plan launches by id

- **GIVEN** the user approved a stored plan
- **WHEN** the conversation agent calls `execute_analysis` with `mode = "plan"` and that `planId`
- **THEN** the tool validates and launches the stored plan with its existing plan-execution semantics

#### Scenario: Ad hoc request launches one step

- **GIVEN** the user explicitly requested a targeted computation
- **WHEN** the conversation agent calls `execute_analysis` with `mode = "adhoc"` and the request
- **THEN** the tool asynchronously launches one analysis step and returns its `runId`
- **AND** it does not await the computation inside the chat turn

#### Scenario: Mode-specific input is exact

- **WHEN** a call supplies neither `planId` nor `request`, both of them, the field of the other mode, `title`, `agent`, or `packages` in plan mode, or no `title` in ad hoc mode
- **THEN** input validation rejects the call before persistence, authorization, or launch
