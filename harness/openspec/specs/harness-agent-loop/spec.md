# harness-agent-loop Specification

## Purpose
The agent loop of the harness runs one conversation of one agent with a model and its tools. It is durable inside a DBOS workflow. It has the same behavior in a chat turn, a workflow step, and a sub-agent.

## Requirements

### Requirement: A loop inside a workflow replays its completed calls

Inside a DBOS workflow, each model call and each tool call of the loop MUST be one checkpointed step. A recovery MUST return the recorded reply or the recorded tool result, and it MUST NOT call the model or run the tool again. A call that did not complete before a crash MUST run again from its start. Outside a workflow, each call MUST run directly, with no checkpoint.

#### Scenario: A recovered run does not call the model again

- **GIVEN** a workflow whose loop completed two model calls and one tool call before the process stopped
- **WHEN** the workflow recovers
- **THEN** the loop gets the two replies and the tool result from the checkpoints
- **AND** the provider gets no request and the tool does not run for those calls

#### Scenario: A chat turn runs its calls directly

- **WHEN** the loop runs outside a workflow
- **THEN** each model call and each tool call runs with no checkpoint

### Requirement: The identity of a model step holds no model id

The identity of a recorded model step MUST NOT depend on the model id. Thus a change of the configured model between two runs does not break the replay of a run that started before the change.

#### Scenario: The configured model changes during a run

- **GIVEN** a run that started with model A, and a configuration that now names model B
- **WHEN** the run recovers
- **THEN** the replay finds each recorded model step

### Requirement: The conversation is append-only

The loop MUST NOT edit, remove, or reorder a message that it sent. Each request of one conversation MUST send the same system prompt and the same declared tools in the same order. The tool choice and the reasoning effort MUST also stay the same. A conversation holds the requests of the run, of a salvage, and of each follow-up request. A pass of the observation log is not a request of the conversation.

#### Scenario: Each request keeps the prefix of the request before it

- **GIVEN** a run with three model requests
- **WHEN** the requests are compared
- **THEN** each request starts with the system prompt, the tools, and the messages of the request before it, byte for byte

#### Scenario: A follow-up request keeps the declared tools

- **WHEN** a caller continues a finished conversation with a follow-up request whose policy lets one tool run
- **THEN** the request declares each tool of the agent, and the tool choice is unchanged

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

### Requirement: A tool failure becomes a result that the model can read

A tool can return an error value, throw, or receive input that fails its schema. Then the call MUST get an error result whose text gives the failure. The run continues, and the model can try again. A fatal error, for example the cancel of the workflow, MUST pass out of the loop and MUST NOT become a tool result.

#### Scenario: A thrown tool error is an error result

- **WHEN** a tool throws during its call
- **THEN** the call gets an error result with the message, and the next model request carries it

#### Scenario: A cancel passes through

- **WHEN** a cancel of the workflow occurs during a tool call
- **THEN** the loop throws the cancel error, and no tool result records it

### Requirement: A cancel of the workflow during a model request ends the loop

The workflow of the loop can be canceled while a model request runs. The loop MUST then throw the cancel error to its caller. It MUST NOT give the cancel as the end of a series or as a different failure, and it MUST NOT send another model request.

#### Scenario: A cancel during the first request

- **WHEN** a cancel of the workflow occurs during the first model request of the loop
- **THEN** the loop throws the cancel error

#### Scenario: A cancel during a later request

- **GIVEN** a loop that completed a request
- **WHEN** a cancel of the workflow occurs during the next request
- **THEN** the loop throws the cancel error, and no salvage and no other model request runs

### Requirement: A denial of the user ends the turn

When the user rejects the approval of a tool call, the call MUST get an `execution-denied` result that carries the feedback of the user. The other calls of the same reply complete. Then the loop MUST stop the turn, and it MUST NOT make a model request after the denial. An approval MUST NOT stop the turn.

#### Scenario: A rejected approval stops the turn

- **GIVEN** a reply with two tool calls, one of which asks for approval
- **WHEN** the user rejects the approval
- **THEN** both calls have results, the rejected call has a denied result, and no model request follows

### Requirement: A submit tool records a candidate and does not end the run

A submit tool MUST check one submission and give it back as accepted, or as refused with the issues. It MUST NOT end the run. The agent ends the run when it finishes its reply. The outcome of the run MUST be the last accepted submission. A refusal MUST state what is wrong clearly enough to repair it.

#### Scenario: The agent submits again after a refusal

- **WHEN** a submission is refused with its issues
- **THEN** the agent can submit again, and the run continues

#### Scenario: The last accepted submission wins

- **GIVEN** a run that submits two accepted candidates and then finishes
- **WHEN** the caller reads the outcome
- **THEN** the outcome is the second candidate

### Requirement: The outcome of a run comes from its recorded tool results

Each agent with an outcome MUST select it from the recorded inputs and results of its tool calls. One rule of precedence applies for each agent. The selection MUST NOT read a value that a tool body stored outside its result. Thus a replay selects the same outcome as the first run.

#### Scenario: A replay selects the same outcome

- **GIVEN** a workflow whose run recorded an accepted submission before the process stopped
- **WHEN** the workflow recovers, and the replay returns the recorded tool result without the tool body
- **THEN** the selection gives the same outcome as the first run

### Requirement: A run with no outcome gets one salvage request

When a run ends with no outcome, and the run was not aborted, the caller MUST send one more request in the same conversation. The request asks for the outcome, and only the terminal tools of the agent can run. When the salvage also gives no outcome, the caller takes its own path for a missing outcome.

#### Scenario: A run that ends on prose is salvaged

- **GIVEN** a planner that ends its run with text and no submission
- **WHEN** the run ends
- **THEN** one salvage request follows, and only the terminal tools of the planner can run in it

#### Scenario: An aborted run is not salvaged

- **WHEN** a run with no outcome ends because the caller aborted it
- **THEN** no salvage request follows

### Requirement: A follow-up request continues the conversation

A caller MUST be able to continue a finished conversation with one harness request. The request is a synthetic user message, thus it opens no turn in a stored thread. A policy limits which tools run, and the declared tools do not change. The caller gets only the new messages and the finish of the follow-up.

#### Scenario: The step summary continues the step conversation

- **WHEN** the workflow asks the step agent for its summary after the task
- **THEN** the request continues the conversation of the step agent, and it declares the same tools

### Requirement: Each unanswered tool call gets a not-run result at each exit

At each exit of the loop, each tool call of the run with no result MUST get an error result. The result states that the turn ended before the call ran. The loop MUST NOT run the call, and it MUST NOT remove a message. The exits include a stop, an abort, a denial, the step cap, a reply cut at the output limit, and a throw. A promoted call is not an unanswered call. It keeps its placeholder result.

A call that started and gave no result MUST get a result that says that the call was stopped, that nobody knows if it finished, and that the model must look before it runs the call again. The model MUST NOT read such a call as a call that did not run. A call that met a failure of the host keeps the not-run result.

#### Scenario: A reply cut at the output limit leaves no unanswered call

- **GIVEN** a reply that the output limit cut, with a complete tool call that did not run
- **WHEN** the run ends
- **THEN** the call has a not-run result, and the next request of the conversation is valid

#### Scenario: A promoted call keeps its placeholder at the exit

- **GIVEN** a turn with a promoted call
- **WHEN** the turn ends
- **THEN** the call keeps its placeholder result, and no not-run result is added for it

### Requirement: The loop continues a reply at the output limit one time

When a series of requests ends on a reply with the finish reason `length`, the loop MUST send one more request. Before the request, each call of the cut reply MUST get a not-run result. The request MUST append a harness message that asks the model to continue the reply and to keep its reasoning short. The request MUST count against the request cap of the run.

When the reply of that request also ends with the finish reason `length`, the run MUST end with the finish reason `length`. A reply at the limit after a later request of the continued series gets a new continuation. The loop MUST NOT continue a reply when the run has no request left, or when the caller aborted the run.

#### Scenario: A reply that spent its output on reasoning continues

- **GIVEN** a model whose first reply holds only reasoning and ends with the finish reason `length`
- **WHEN** the next reply gives text and stops
- **THEN** the run ends with the finish reason `stop`, and the second request ends with the continuation message

#### Scenario: A second stop at the limit ends the run

- **GIVEN** a model whose first two replies end with the finish reason `length`
- **WHEN** the run ends
- **THEN** the finish reason is `length`, and the model got two requests

### Requirement: The run ends at its step cap

A run MUST end when it reaches its step cap, and its finish MUST report that it reached the cap. The loop MUST NOT send a wrap-up request at the cap.

#### Scenario: A capped run reports the cap

- **WHEN** a run reaches its step cap with tool calls in its last reply
- **THEN** the run ends, each call has a result, and the finish reports the cap

### Requirement: An abort keeps the partial reply

When the caller aborts a run, the run MUST end with the reason `aborted`. When the reply in flight has content, the partial reply MUST join the transcript with the interruption marker. An empty partial adds no message.

#### Scenario: An abort during streaming keeps the text

- **GIVEN** a chat turn whose reply streamed some text
- **WHEN** the user aborts the turn
- **THEN** the stored transcript holds the partial reply with the interruption marker

### Requirement: The model sees a tool picture only where the wire carries it

A tool result can carry an ordered list of pictures beside its data. When the provider carries a picture in a tool result, each picture MUST reach the model in the tool result. The pictures keep their order, after the text of the data. Otherwise, the loop MUST drop the pictures, keep the data, tell the model that it did not see the picture, and log one warn with the count.

#### Scenario: A provider without pictures in tool results

- **GIVEN** an OpenAI-compatible provider that carries no picture in a tool result
- **WHEN** a tool returns two pictures
- **THEN** the model gets the data with a sentence that says that it saw no picture, and one warn gives the count 2

### Requirement: A cut text for a model divides no word and says that it is cut

One function, `cutText`, MUST cut each text for a model that is longer than its limit. The cut MUST be at a space, and the text MUST end with `… (cut)`. When the reader has a way to the whole text, the mark can name it, for example `… (cut, read the finding for the rest)`. The mark counts toward the limit. A model completes a divided name: from `SMG107–SMG10` it made the name of a different gene. When no space is near the limit, as in a sequence, the cut MUST be at the limit and MUST have the mark. An excerpt, a page, and a search that state the cut in their own line or field MUST use the same index, and they carry no second mark.

A text that only a person or a log reads is out of the scope of this rule, for example the title of a thread and the detail of a tool call.

#### Scenario: The line of a finding in the memory delta

- **GIVEN** a finding of more than 800 characters whose limit is inside the name of a gene
- **WHEN** the memory delta renders
- **THEN** the line holds no part of the name, and it ends with `… (cut, read the finding for the rest)`

#### Scenario: The columns of a wide table

- **GIVEN** a table with long column names that together pass the limit of the header readout
- **WHEN** the readout gives the columns
- **THEN** each shown name is whole, and the text ends with `… (cut)`

### Requirement: A long tool result is cut to an excerpt

When the text of a tool result is longer than the cap of its tool, the model MUST get an excerpt. The cap is 32,768 characters, and a tool can declare a different cap. The excerpt holds a line that states the cut and the cap, and the reference when the text is kept. Then it holds at most the first 4,096 characters, a marker with the count of the characters left out, and at most the last 8,192 characters. Each of the two is cut at a space. A denial keeps its text. The excerpt depends only on the text, the cap, the reference, and the choice to keep.

#### Scenario: A tool declares a larger cap

- **GIVEN** a tool that declares a cap of 98,304 characters
- **WHEN** a call of the tool gives a result of 60,000 characters
- **THEN** the model gets the whole result

#### Scenario: A rerun gives the same excerpt

- **WHEN** a tool call with a long result runs again after a recovery
- **THEN** the excerpt is byte-identical to the excerpt of the first run

### Requirement: The text of a cut result is kept for read_tool_output

The run can have a tool output store, and the agent can declare `read_tool_output`. Then the loop MUST keep the text of a cut result under a reference before the result joins the transcript. The kept text holds up to 1,048,576 characters, else the first and the last 524,288. The reference MUST be the same on each rerun of the call, and the write is an upsert.

#### Scenario: The agent reads the kept text

- **WHEN** the agent calls `read_tool_output` with the reference of a cut result
- **THEN** it reads the kept text

### Requirement: A tool call record survives a replay

A tool result can carry a call record for process-local state. The loop MUST give each record to its tool after each round, in the order of the calls. This occurs on the first run and on each replay. The model MUST NOT read the record.

A failure of the host during a call ends the reply, and the work pauses. The durable step of the call MUST record that failure with the call record that the tool gives, thus a replay gives the same record and returns to the same wait. When a failure of the host cuts a reply, the loop MUST wait until each call of the reply that started ended. This wait has no limit. When the caller aborts, for example at a stop of a person or at a time limit, the loop MUST wait for these calls for at most 5 seconds. Then the loop MUST give the record of each call that completed, in the order of the calls, and the work pauses or ends only after that. A cancel of the workflow MUST give no record, also a cancel that comes after a failure of the host, and it MUST end the wait at once. A call that waits for its turn behind another call MUST NOT start after the cut, and not after a cancel of the workflow.

When more than one call of a reply meets a failure of the host, the first of them in the order of the calls MUST give the cause of the pause, on the first run and on each replay. A refused access with no `suspend` MUST fail the work, also beside a failure that the work waits for. When the step of a call cannot be stored, the work MUST fail, and it MUST NOT pause.

#### Scenario: The lineage of a replayed exec is folded

- **GIVEN** a step workflow that recovers after an `execute_command` call completed
- **WHEN** the replay returns the recorded result
- **THEN** the tool folds the record of the call, as on the first run

#### Scenario: A call completes beside a call that meets an outage

- **GIVEN** a reply with two calls, where the first call completes with a call record and the second call meets `HostOutage`
- **WHEN** the work pauses
- **THEN** the tool of the first call got its record before the wait

#### Scenario: A restart during the wait of a call with a record

- **GIVEN** work that waits because a call with a call record met `HostOutage`
- **WHEN** the host restarts
- **THEN** the tool gets the same record again, the body of the tool does not run again, and the work returns to the same wait

#### Scenario: A call completes after the failure of the host beside it

- **GIVEN** a reply with two calls, where the second call meets a failure of the host while the first call runs
- **WHEN** the first call completes after that failure
- **THEN** the work pauses after the end of the first call, its tool got its record, and the model reads its result
- **AND** the same is true after a crash during the pause

#### Scenario: A failure of the host stops the call beside it

- **GIVEN** a pause after a failure of the host whose abort stopped the call beside it
- **WHEN** the host restarts
- **THEN** the work returns to the same wait

#### Scenario: A call waits behind the call with the failure

- **GIVEN** a reply with two calls that run one after the other
- **WHEN** the first call meets a failure of the host
- **THEN** the second call does not start, and the model reads that it did not run

#### Scenario: Two calls meet different failures of the host

- **GIVEN** a reply where the first call meets `CredentialRefused` after the second call met `HostOutage`
- **WHEN** the work pauses
- **THEN** the cause of the pause is the one of the first call

#### Scenario: A cancel during the wait for a call

- **GIVEN** a call that ignores its signal beside a call that met a failure of the host
- **WHEN** the workflow is canceled
- **THEN** the run ends with the cancel, with no wait for the call and with no pause

#### Scenario: The step of the failed call is not stored

- **GIVEN** a call that met a failure of the host
- **WHEN** its step cannot be stored
- **THEN** the work fails with that error, and it does not pause

#### Scenario: A call ignores a stop

- **GIVEN** a call that ignores the abort signal
- **WHEN** a person stops the turn
- **THEN** the turn ends after at most 5 seconds of wait
- **AND** the model reads that the call started and that nobody knows if it finished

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

### Requirement: The loop gives each completed round to an optional sink

A caller outside a workflow MUST be able to give a round sink. The loop MUST give the sink each message that it appends, one time, in order: before each model request, at each exit, and before a throw. Before a throw, the unanswered calls get their not-run results first. A loop inside a workflow gives no sink.

#### Scenario: The store holds a round before the next request

- **WHEN** a round of tool results completes in a chat turn
- **THEN** the sink stores the round before the next model request is sent

### Requirement: Each model call is recorded when it completes

The loop MUST record the token usage of each model call when the call completes. It records counters and one usage record, whose key a replay gives again. A replay MUST NOT count a call a second time. The finish of a run carries the usage of its own calls, and the root of a turn also carries the total of the turn.

#### Scenario: A replay does not count again

- **WHEN** a workflow recovers and replays a recorded model step
- **THEN** the counters do not grow for that call, and the usage record has the same key as before

### Requirement: The loop caches its prompt prefix by default

The loop MUST cache the prompt prefix with a policy of 5 minutes unless the caller gives another policy or `off`. One policy MUST apply to each request of a run. Each request MUST mark the end of the system prompt and the last message that can carry a marker. The request itself carries no marker.

#### Scenario: Each request reads the prefix of the last one

- **WHEN** a run sends its second request
- **THEN** the second request carries the same system marker, and its message marker moves to its last message

### Requirement: Each request of a run carries one reasoning effort

The effort of a run MUST resolve in this order: the effort that the caller gives, the effort of the provider configuration, and then the default of the harness. The model can refuse that effort, and then the effort MUST go down to an effort that the model accepts. Each request of the run MUST carry the same effort.

#### Scenario: No effort from the caller

- **WHEN** a run starts with no reasoning effort
- **THEN** each request of the run carries the effort of the provider configuration

### Requirement: Each tool call is reported with its own outcome and duration

The loop MUST emit a `tool-started` event and a `tool-finished` event for each tool call. The `tool-finished` event carries the outcome (`ok`, `error`, `denied`, or `backgrounded`), the time of the call itself, and the detail that the tool describes. A `backgrounded` outcome carries the id of the background call. A loop that runs inside a tool call MUST set the id of that call on the source of each event.

#### Scenario: Two parallel calls report their own durations

- **WHEN** one reply calls two tools that run for 1 s and 5 s
- **THEN** the two `tool-finished` events report about 1,000 ms and about 5,000 ms

#### Scenario: A promoted call reports its background id

- **WHEN** a user message promotes a running call
- **THEN** its `tool-finished` event carries the outcome `backgrounded` and the id of the background call

### Requirement: The loop writes one finish record for each run

The loop MUST write one record when a run ends. The record gives the count of the steps, the finish reason, the cap state, and the usage. A run that ended as intended logs at `info`. A run that reached the cap or ended on a denial logs at `warn`. A run that gave no result logs at `error`. Each record carries the agent id and the call path.

#### Scenario: A capped run logs a warn

- **WHEN** a run reaches its step cap
- **THEN** one `warn` record gives the reason and the step count

### Requirement: Each model failure is classified one time

A model call MUST retry a transient failure a bounded number of times. When the call fails, one classifier MUST name the class of the failure: a provider outage (retries spent), a billing refusal, a missing or invalid credential, or another failure. Each class keeps the outcome that it has before this change.

#### Scenario: A provider outage is named

- **WHEN** a model call fails with HTTP 503 on each retry
- **THEN** the failure has the class of a provider outage, and the run takes the same path as before this change

### Requirement: A sub-agent runs under a child session

A tool that runs a sub-agent MUST run it under a child session. The agent id of that session is the sub-agent, and its call path extends the call path of the caller. The session of the caller does not change. The messages of the sub-agent are not stored with the turn.

#### Scenario: The events of a sub-agent carry its call path

- **WHEN** the planner runs inside a call of `start_agent`
- **THEN** each event of the planner carries the call path of the conversation agent, then the planner

### Requirement: The loop reports each retry of a model request

The model binding MUST accept `onRetry`. The retry envelope of the provider MUST call it before the wait of each retry of a request, with the id of the request, the number of the retry, the count of retries, the wait, and the HTTP error status of the failed attempt when it has one. The loop MUST then emit the part `data-model-retry` with the same id, the number, the count, the time of the next attempt, and the status. The part MUST be transient: the stored transcript does not hold it. A failed write of the part MUST NOT change the request.

#### Scenario: A request that the envelope retries

- **GIVEN** a provider with one retry, and a model whose first attempt fails with `503`
- **WHEN** the loop sends the request
- **THEN** the loop emits one `data-model-retry` part with the retry 1 of 1 and the status `503`, and the second attempt gives the reply

### Requirement: The loop repairs a tool name that a proxy alias left behind

When the model calls a tool that the request does not declare, and the name is one lowercase word, an underscore, and the id of a declared tool, the loop MUST run the call as a call of that declared tool, and it MUST log the alias. The loop MUST NOT change the name of a call of a declared tool. Each other unknown name MUST stay an unknown tool.

#### Scenario: An alias runs its tool

- **GIVEN** an agent that declares `search_gene`
- **WHEN** the model calls `art_search_gene`
- **THEN** the loop runs `search_gene`, and the recorded call names `search_gene`

#### Scenario: An unknown name stays unknown

- **WHEN** the model calls `art_write_file`, and no tool `write_file` is declared
- **THEN** the call stays a call of an unknown tool

### Requirement: The loop moves a run to the model that answered a fallback

The loop MUST hold the model of each run. The run starts on the model of `LoopOptions.provider`.

When a completed step reports a `fallback_message` iteration, the loop MUST move the run to the model that the iteration names. Each later request of the run MUST go to that model, also inside the same series. The loop MUST NOT move the run when the iteration names no model, when the named model is the model of the step, or when the current provider has no `withModel` member.

The loop MUST call `LoopOptions.onModelChange` with the model id at each move, and it MUST wait for the call before the next request.

#### Scenario: The request after a fallback goes to the fallback model

- **GIVEN** a provider with a `withModel` member, on the model `claude-opus-5-5`
- **AND** a first step that calls a tool and reports a `fallback_message` iteration for `claude-opus-5`
- **WHEN** the loop sends the request after the tool result
- **THEN** the request goes to the provider of `claude-opus-5`
- **AND** `onModelChange` received `claude-opus-5` one time

#### Scenario: A provider with no other model keeps its model

- **GIVEN** a provider with no `withModel` member
- **WHEN** a step reports a `fallback_message` iteration
- **THEN** each later request goes to the same provider, and `onModelChange` receives no call

### Requirement: The loop sends a declined request again to a fallback model

When a step ends with the finish reason `content-filter` and reports no `fallback_message` iteration, the loop MUST select a fallback model. The model is `stop_details.recommended_model` of the response when present, or else the `refusalFallbackModel` of the current provider. The loop MUST send the request again when a model is selected, the model is not the model of the step, and the current provider has a `withModel` member.

For a retry, the loop MUST NOT record the declined step as a completed reply. It MUST keep the text of the declined reply as an interrupted reply, with no thinking and no tool call. When it kept text, a harness request MUST ask the model to continue the reply from where it stopped. The loop MUST then move the run to the selected model, as the move after a fallback does, and it MUST send the next request to that model. The retry MUST count against the request cap of the series.

The loop MUST emit a `data-model-refusal` part with the outcome `fallback` and the selected model for a declined step that it sends again. A declined step that the loop does not send again keeps the outcome `stopped`, and the series ends with `content-filter`.

#### Scenario: A decline with no fallback goes to the refusal fallback model

- **GIVEN** a provider on the model `claude-opus-5-5` whose `refusalFallbackModel` is `claude-opus-5`
- **AND** a first step that ends with `content-filter` after the text `Part 2`, with a cut tool call, and no fallback iteration
- **WHEN** the loop runs
- **THEN** the second request goes to the provider of `claude-opus-5`
- **AND** the conversation holds the text `Part 2` as an interrupted reply, followed by the harness request to continue, and no tool call of the declined step
- **AND** the loop emitted one `data-model-refusal` part with the outcome `fallback` and the model `claude-opus-5`

#### Scenario: The recommended model of the refusal wins

- **GIVEN** a declined step whose `stop_details.recommended_model` is `claude-opus-4-8`
- **AND** a provider whose `refusalFallbackModel` is `claude-opus-5`
- **WHEN** the loop sends the request again
- **THEN** the request goes to the provider of `claude-opus-4-8`

#### Scenario: A decline on the fallback model ends the series

- **GIVEN** a run on the model `claude-opus-5` whose `refusalFallbackModel` is `claude-opus-5`
- **WHEN** a step ends with `content-filter`
- **THEN** the loop sends no other request, the run finishes with `content-filter`, and the refusal part has the outcome `stopped`

#### Scenario: A decline with no text sends the same view again

- **GIVEN** a declined step with no text
- **WHEN** the loop sends the request again
- **THEN** the second request sends the same messages as the first request

### Requirement: The loop counts each declined request

The loop MUST count each model request that the provider declined on the counter `cortex.harness.agent.model_refusals`. The count carries the agent id, the declined model, and the outcome. The outcome is `fallback` when the provider answered with another model, `retry` when the loop sent the request again to another model, and `stopped` when no model answered. A `fallback` or a `retry` count also carries the model that answered.

#### Scenario: The loop sends a declined request again

- **WHEN** the provider declines a request on `claude-opus-5-5` with no fallback, and the loop sends it again to `claude-opus-5`
- **THEN** the counter grows by one with the outcome `retry`, the model `claude-opus-5-5`, and the fallback model `claude-opus-5`

#### Scenario: No model answers

- **WHEN** the provider declines a request, and the loop has no model to send it to
- **THEN** the counter grows by one with the outcome `stopped`, and the count carries no fallback model

### Requirement: The loop records a fallback reply as the provider documents it

The loop MUST record the reply of a step that a fallback model answered with each part after the last `fallback` part. It MUST remove each reasoning part before the last `fallback` part, and it MUST keep the `fallback` part in its position. A reply with no `fallback` part keeps its reasoning parts.

#### Scenario: The thinking after the switch stays

- **GIVEN** a step whose reply holds a reasoning part, a `fallback` part, a second reasoning part, and a tool call, with a `fallback_message` iteration
- **WHEN** the loop records the step
- **THEN** the recorded reply holds the `fallback` part, the second reasoning part, and the tool call, in that order

### Requirement: The calls of one reply that are not concurrent run one at a time, in order

The loop MUST run each call of a tool that does not declare `concurrent: true` alone. Such calls MUST run in the order of the reply. A call of a concurrent tool MUST NOT wait for another call. The order applies to one series of requests. A call of one run MUST NOT wait for a call of a different run, of a different session, or of a sub-agent. A promoted call leaves its place in the order when its placeholder returns. The next call of the reply then runs while the promoted work continues.

The wait for the turn of a call MUST be inside the durable step of the call. The duration of the call MUST NOT include the wait.

#### Scenario: Two edits of one file in one reply

- **GIVEN** a file that holds `alpha beta`
- **WHEN** one reply calls `edit_file` two times on the file, the first call replaces `alpha` and the second call replaces `beta`
- **THEN** the file holds both replacements
- **AND** each call gives `ok`

#### Scenario: Calls that are not concurrent do not overlap

- **WHEN** one reply calls a tool that is not concurrent two times, and each call runs for 100 ms
- **THEN** the second call starts after the first call ends
- **AND** each `tool-finished` event reports about 100 ms

#### Scenario: Concurrent calls overlap

- **WHEN** one reply calls a concurrent tool two times, and each call runs for 100 ms
- **THEN** the two calls run at the same time

#### Scenario: Two runs do not wait for each other

- **WHEN** two runs each call a tool that is not concurrent, at the same time
- **THEN** the two calls run at the same time

#### Scenario: A promoted call frees the order

- **GIVEN** a reply with two calls of a tool that is not concurrent
- **WHEN** a user message promotes the first call
- **THEN** the second call is promoted in the same step, and the next request holds the message

### Requirement: The loop takes the inbox of its turn at each step boundary

Inside a chat turn, the loop MUST read the inbox of the thread before each model request and after the last request of a series. Each new item MUST enter the request as a message, after the results of the tool calls. A series that ends with a final text and a new item MUST send one more request. The read MUST be a durable operation, thus a replay takes the same items.

#### Scenario: An item enters after the tool results

- **GIVEN** a reply with one tool call, and an item that arrived during the call
- **WHEN** the next request is prepared
- **THEN** the messages end with the tool result, then the item

#### Scenario: A replay takes the same items

- **GIVEN** a turn that took two items at a boundary and then crashed
- **WHEN** the turn recovers
- **THEN** the request holds the same two items, and an item that arrived during the crash waits for the next boundary

### Requirement: A model request is canceled and sent again before its first output part

A user message can arrive before the first output part of a model request. Then the loop MUST abort that request only. It MUST add the message and send the request again. The step of the model call MUST record one call. The abort MUST NOT reach the tools or the turn. After the first output part, the message MUST wait for the step boundary.

#### Scenario: A preempted request records one call

- **GIVEN** a model request with no output part yet
- **WHEN** a user message arrives
- **THEN** the provider gets two requests, the second one ends with the message, and the step records one model call

#### Scenario: A replay of a preempted step sends nothing

- **GIVEN** a step whose request was canceled and sent again
- **WHEN** the turn recovers and replays the step
- **THEN** the provider gets no request, and the transcript is the same

### Requirement: A host interrupts a model request for a queued message

`ChatTurns.interrupt(turnId)` MUST stop the model request in flight of the turn at any point before its first tool call, when the inbox of the thread holds a new item. The turn MUST take the items, and it MUST send the request again with them in the same recorded model step. The tools of the turn MUST continue.

#### Scenario: Send now during a reply

- **GIVEN** a turn whose model request streams text, and a message that `open` queued
- **WHEN** the host interrupts the turn
- **THEN** the provider gets a second request with the message, and the turn records one model step

#### Scenario: Nothing to send

- **GIVEN** a turn whose model request streams text, and an inbox with no new item
- **WHEN** the host interrupts the turn
- **THEN** the result is `no_request`, and the request continues

#### Scenario: A turn of a different process

- **GIVEN** a turn that a different process runs, and a message that `open` queued
- **WHEN** the host interrupts the turn
- **THEN** the result is `sent`, and the turn of the other process decides

#### Scenario: An ended turn

- **WHEN** the host interrupts a turn that does not run
- **THEN** the result is `not_found`

### Requirement: An interrupt removes the text of the stopped request

The text of a request that an interrupt stopped MUST go from the stream of the turn with a `text-superseded` frame, and from the stored reply. With no interrupt, a message reaches a request only before its first output part, or at the next step boundary.

#### Scenario: The stored reply after an interrupt

- **GIVEN** a request that streamed text, and an interrupt
- **WHEN** the turn ends
- **THEN** the stream removes the first text, and the stored reply holds only the text of the request after the interrupt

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
