## RENAMED Requirements

- FROM: `### Requirement: submit_plan resolves each package against the census`
- TO: `### Requirement: submit resolves each package against the census`

- FROM: `### Requirement: generate_plan shows the card of the plan that it makes`
- TO: `### Requirement: The report of a planner shows the card of its plan`


## MODIFIED Requirements

### Requirement: Plan generation runs as an internal planner sub-agent loop

The conversation agent SHALL generate plans by starting a planner with `start_agent`.
A call of the planner SHALL drive an internal `planner` `AgentDefinition` via `runWithSalvage`
(wrapping `runLoop`) under a child session derived with
`forSubAgent(ctx.session, "planner")`. The planner SHALL communicate its result
only through terminal tool calls; its text reply SHALL be discarded.

#### Scenario: Conversation agent invokes generate_plan

- **WHEN** the conversation agent needs an analysis plan
- **THEN** it calls `start_agent` with `{ role: "planner", brief, request }`
- **AND** the call runs the planner sub-agent via `runWithSalvage` under a `forSubAgent` child session

#### Scenario: Planner outcome selected from the recorded tool results

- **WHEN** the planner finishes its loop
- **THEN** the tool selects the outcome from the recorded results of the terminal tool calls, not from the planner's text reply

### Requirement: submit resolves each package against the census

`submit` MUST resolve each `packages` entry against the package census of the session with `resolveQuery`, the ladder of the link pass. It MUST refuse a bare name that both tracks hold, and the issue MUST name the two prefixed forms. It MUST refuse a name that the pool does not hold, and the issue MUST name the spelling that the pool holds when the ladder finds one. A census that the planner cannot read MUST refuse no entry, because the link pass judges each entry at launch.

#### Scenario: A name of both tracks is refused

- **GIVEN** a census whose pool holds `igraph` in the Python track and in the R track
- **WHEN** the planner submits a step whose packages include `igraph`
- **THEN** the submit is refused, and the issue names `python:igraph` and `r:igraph`

#### Scenario: A name that the pool does not hold is refused

- **GIVEN** a census whose pool does not hold `sklearn`
- **WHEN** the planner submits a step whose packages include `sklearn`
- **THEN** the submit is refused, and the issue names the entry

#### Scenario: An unreadable census refuses nothing

- **GIVEN** a census that the planner cannot read
- **WHEN** the planner submits a plan
- **THEN** no package issue is reported

### Requirement: The plan validation refuses a package location

The shared plan validation MUST parse each package entry with `parseQuery`,
and it MUST report one issue for each parse error. The two callers of the
validation are the re-validation of `submit` and the pre-launch
re-validation of a stored plan. The issue MUST name the step and the
offending entry. An absent `packages` array MUST pass, because the stored
plans from before this change carry none. The validation holds no parser
of its own, thus it cannot disagree with the link pass.

A `location` error refuses a path, a URL, or a store directory. An
`unsupported_specifier` error refuses a version specifier that is not
`==`, because a range such as `numpy>=1.26` otherwise becomes a package
name. An `unknown_prefix` error refuses a prefix that is not `python:` or
`r:`, and the issue MUST name the two permitted prefixes.

#### Scenario: A path is refused

- **GIVEN** a candidate plan step whose packages include `/mnt/libs/store/scanpy-1.12.3-e71bae79`
- **WHEN** the planner submits the plan
- **THEN** the submit is rejected, with an issue that names the step and the entry

#### Scenario: A requirement form passes

- **GIVEN** a step whose packages are `["scanpy", "numpy==1.26.4"]`
- **WHEN** the plan validates
- **THEN** no package-form issue is reported

#### Scenario: A range specifier is refused

- **GIVEN** a step whose packages include `numpy>=1.26`
- **WHEN** the plan validates
- **THEN** an issue names the step and the entry, and it names the `==` form

#### Scenario: A prefixed form passes

- **GIVEN** a step whose packages are `["python:igraph", "r:decoupleR==2.17.0"]`
- **WHEN** the plan validates
- **THEN** no package-form issue is reported

#### Scenario: An unknown prefix is refused

- **GIVEN** a step whose packages include `bioc:fgsea`
- **WHEN** the plan validates
- **THEN** an issue names the step and the entry, and it names `python:` and `r:` as the permitted prefixes

#### Scenario: A leading space does not defeat the prefix guard

- **GIVEN** a step whose packages include `" bioc:fgsea"`
- **WHEN** the plan validates
- **THEN** an issue names the step and the entry

### Requirement: Validation rejections are recorded

A rejecting `submit` SHALL record each rejection at `debug` through the tool's `Logger`,
carrying the issue count and the issues themselves.

A rejection is the direct evidence of why plan generation is struggling, and it is otherwise
unrecoverable: the issue list is handed to the model and then discarded. Since the planner's tool
surface is the terminal set alone, a rejected submit is the only validation feedback it ever
receives, and each one costs a real iteration out of a bounded budget. A planner that exhausts
that budget is otherwise indistinguishable from one that never tried.

The issues are already structured (`path`, `code`, `message`) and already model-facing, so
recording them exposes nothing the conversation transcript does not hold.

#### Scenario: A rejecting submit records its issues

- **GIVEN** a planner that calls `submit` with a plan that fails re-validation
- **WHEN** the tool returns `{accepted: false, issues}`
- **THEN** a record is written at `debug` carrying the issue count and the issues

#### Scenario: An accepted plan records no rejection

- **GIVEN** a planner whose first `submit` call validates
- **WHEN** the tool returns `{accepted: true, plan}`
- **THEN** no rejection record is written

### Requirement: The report of a planner shows the card of its plan

When a planner ends with an accepted plan, the call that ran it MUST give one `data-plan` part for that plan, with the provenance of the caller: from the conversation agent when the planner runs in the call, and as the part 0 of the background call when a planner instance runs. It MUST build the card from the result of the planner, with no read of the plan store, thus a replay gives the same card under the same id. Any other outcome MUST emit no plan card.

The result of the planner MUST also give the full views of the claims of an accepted plan. The card MUST carry these views, thus the live card equals the card of the stored plan. The call MUST remove the views from the result before the model gets it, because `claims` of `plan_complete` gives their titles. A result that an older version checkpointed has no views, and its card then has no `claims`.

#### Scenario: A completed plan shows its card

- **WHEN** a planner ends with `plan_complete` for the plan `pln-1a2b3c4d`
- **THEN** the call emits one `data-plan` part whose `planId` is `pln-1a2b3c4d`
- **AND** the part carries the provenance of the conversation agent

#### Scenario: A blocker shows no card

- **WHEN** the planner reports a blocker
- **THEN** the call gives no `data-plan` part

#### Scenario: The live card carries the claim views

- **GIVEN** a planner that submits a plan whose step cites `R-0001@e7d0`
- **WHEN** a planner ends with `plan_complete`
- **THEN** the `data-plan` part holds the view of `R-0001@e7d0`, equal to the view of the card of the stored plan
- **AND** the result that the model gets has no `claimViews` key

### Requirement: show_plan shows an earlier plan again

The conversation prompt and the description of `show_plan` MUST NOT tell the agent to show a new plan with `show_plan`, because the report of the planner shows it. `show_plan` shows a stored plan again.

#### Scenario: The prompt has no show step after a new plan

- **WHEN** the conversation prompt and the `show_plan` description are read
- **THEN** neither tells the agent to call `show_plan` for the plan that a planner just made
