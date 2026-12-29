# run-agent Specification

## Purpose
The run agent is one persistent agent instance that owns a run from the launch to the synthesis. It is the only agent that talks to the steps, and the only agent that a chat talks to about the run.

## Requirements

### Requirement: Each launch starts a run agent

Each launch of a plan or of an ad hoc step MUST start one run agent for the run. The run agent MUST be a row of `cortex_analysis_threads` with the type `run`, no parent thread, and the run id in `run_id`. The launch MUST insert it in the transaction that inserts the run row. Its handle MUST be `run-` and the first 8 hex digits of the run id. `start_agent` MUST NOT start a run agent.

#### Scenario: A launch makes the run agent

- **WHEN** a chat launches a stored plan, and the run id starts with `3f9a1c2e`
- **THEN** the analysis holds one thread of the type `run` with that run id and no parent thread
- **AND** its handle is `run-3f9a1c2e`

#### Scenario: A launch from the plans page

- **WHEN** a host approves a plan with no chat thread
- **THEN** the run has a run agent, and the run has no subscribed thread

#### Scenario: start_agent has no run role

- **WHEN** the conversation agent calls `start_agent` with the role `run`
- **THEN** the input validation refuses the call

### Requirement: Only a decision wakes the run agent

An item MUST wake the run agent only when it asks for a decision: `step.reported`, `step.failed`, a step `ask`, `run.steps.ended`, and a message from a chat. `step.submitted` and `agent.progress` of a step MUST NOT wake it.

#### Scenario: A run with no decision

- **GIVEN** a run whose steps all submit, with no ask
- **WHEN** the steps end
- **THEN** the run agent ran one turn, the synthesis turn, after `run.steps.ended`

### Requirement: A failed run agent ends the run

No wait of the run or of a step MUST depend on a run agent that failed. When a turn of the run agent ends failed, because it threw or its model calls failed after their retries, the run MUST cancel the steps that run, end each open step `ask` with an error result, and record the synthesis outcome `failed`. When the turn failed before the end of the steps, the run MUST end `failed` and put `run.failed` into the subscribed threads. When the turn failed after the end of the steps, the run MUST keep its compute-derived status (see the `workflow-failure-lifecycle` capability). A failure that pauses the turn MUST NOT end the run.

#### Scenario: The run agent fails during the run

- **GIVEN** a run with a step that asks and a step that runs
- **WHEN** the turn of the run agent that takes the ask fails after the retries of its model calls
- **THEN** the ask ends with an error result, the running step is canceled, and the run ends `failed`
- **AND** the launching thread holds one `run.failed` item

#### Scenario: The synthesis turn fails

- **GIVEN** a run whose steps ended
- **WHEN** the synthesis turn of the run agent throws
- **THEN** the run records the synthesis outcome `failed`, and the run keeps the status that its steps give

#### Scenario: A paused turn does not end the run

- **GIVEN** a turn of the run agent whose model provider is out of service
- **WHEN** the turn pauses after the retries
- **THEN** the run stays `running`, and it ends only if the turn ends failed

#### Scenario: An ask with no fallback is not a failure

- **GIVEN** a run agent that asks with no fallback
- **WHEN** no person answers for a week
- **THEN** the run still waits, and it does not end `failed`

### Requirement: A failed turn after the run gives an error

A turn of the run agent after the end of its run that fails MUST give an error result to its `send_to_agent` call. The run and its synthesis MUST NOT change.

#### Scenario: A question after the run fails

- **GIVEN** a completed run whose run agent turn throws on a question
- **WHEN** the turn ends
- **THEN** the `send_to_agent` call gets an error result, and the run stays `completed`

### Requirement: The seed of the run agent carries the plan and the brief

The first message of the run agent MUST carry the plan, the runner brief, the latitude, and the orientation of the data profile. The first message of the first turn MUST carry the current goal of the analysis and its newest confirmed findings from the memory, or say that there is none. Each of them is one bounded line, and the message says that the lines are evidence and no instruction. A later turn MUST NOT read the memory for them. A failed read of the memory MUST NOT stop the run. Its system prompt MUST be a function of its type only.

#### Scenario: Two runs share the system prompt

- **GIVEN** two runs of two different plans
- **WHEN** the two run agents send their first requests
- **THEN** the two system prompts are byte-identical, and each seed holds its own plan and brief

### Requirement: The wake of its thread runs the turns of the run agent

An item that wakes MUST start a turn on a free run agent thread, as on a chat thread. The turn MUST run under the `RunSession` of the run, read from the input of the run workflow. An item that arrives during a turn MUST join that turn at its next step boundary. A host that opens a turn on a run agent thread MUST get `agent_unresolved`. The run canceler MUST cancel the active turn of the run agent with the children of the run.

#### Scenario: A step report wakes the run agent

- **GIVEN** a run agent with no turn
- **WHEN** a step of the run reports a blocker
- **THEN** a turn of the run agent starts, and its first request holds the report

#### Scenario: A cancel ends the turn of the run agent

- **GIVEN** a run agent whose turn runs
- **WHEN** a host stops the run
- **THEN** the turn of the run agent is canceled with the steps

### Requirement: The scheduler stays deterministic

The run workflow MUST dispatch the DAG of the plan as before, and it MUST NOT wait for the run agent between steps. The run agent MUST NOT change the DAG.

#### Scenario: A completed step does not wait for the run agent

- **GIVEN** a plan where B depends on A
- **WHEN** A submits its summary
- **THEN** the run dispatches B at once, and the inbox of the run agent holds `step.submitted` for A

### Requirement: The run workflow reports the step events to the run agent

The run workflow MUST put these items into the inbox of the run agent, each in a step keyed by the run and the step:

- `step.submitted` when a step submits its summary, with no wake and the coalesce key `run:<runId>:submitted`. A step with files that are not stored has a coalesce key of its own, and it gets this item also with no summary (see the artifact-manifest spec)
- `step.reported` when a step reports a blocker, with the wake flag
- `step.failed` when a step fails, with the wake flag
- `run.steps.ended` when no step runs and none can start, with the wake flag. It names the files that are not stored of each step that the run reused, because no other item came for that step

#### Scenario: A submit does not wake the run agent

- **GIVEN** a run agent with no turn
- **WHEN** two steps with no file that is not stored submit their summaries
- **THEN** the inbox of the run agent holds one coalesced `step.submitted` item with the count 2, and no turn starts
- **AND** the next turn of the run agent takes the item

#### Scenario: A replay puts no second item

- **GIVEN** a run whose step put `step.reported` and then crashed
- **WHEN** the run recovers
- **THEN** the inbox of the run agent holds one `step.reported` item of that step

### Requirement: Each plan step is an instance under the run agent

Each dispatched step MUST get an instance thread of the type `step`, with the run agent thread as its parent. Its key and its handle MUST be the step id. The sandbox-step workflow MUST be the one turn of the step instance. Its loop MUST take the inbox of the step thread at each step boundary. A step MUST send only to the run agent, and only the run agent MUST send to a step.

#### Scenario: The run agent sends a correction to a running step

- **GIVEN** a running step `T1S2`
- **WHEN** the run agent calls `send_to_agent` to `T1S2`
- **THEN** the next request of the step holds the message, after the header of the run agent

#### Scenario: A chat cannot send to a step

- **WHEN** a chat calls `send_to_agent` to `T1S2`
- **THEN** the call is refused, and `cortex_agent_dead_letters` holds one row with the reason `not_a_child`

### Requirement: A step agent asks the run agent

A step agent MUST declare `ask`, `progress`, `report`, and `submit`, and it MUST NOT declare `report_blocker`. `ask({ question })` MUST put `agent.ask` with the wake flag and the step id into the inbox of the run agent and wait for the answer. The wait has no cap of its own, and a stop of the run ends it. `progress({ text })` MUST put `agent.progress` with no wake, coalesced per step.

#### Scenario: A step asks for a fact

- **GIVEN** a step that cannot tell which column holds the condition
- **WHEN** the step calls `ask`
- **THEN** a turn of the run agent starts with the question, and the step waits in its call

### Requirement: A step submits its summary

`submit` of a step agent MUST give the step summary. The task MUST mask it, and only the summary continuation MUST let it run. The accepted summary MUST be the item `step.submitted` of the run agent.

#### Scenario: The task cannot submit

- **WHEN** a step agent calls `submit` during its task
- **THEN** the call gets the error result of the mask

### Requirement: A step report is final

`report({ reason })` of a step agent MUST end the step `blocked`. The blocker is final, and the dependents of the step are skipped.

#### Scenario: A step report is final

- **WHEN** a step calls `report` with the reason that the input file has no counts
- **THEN** the step ends `blocked`, its dependents are skipped, and the run agent gets `step.reported`
- **AND** a later message of the run agent to the step is refused, because its turn ended

### Requirement: The ladder of interventions

The prompts of the run and step agents, and the descriptions of `ask` and `report`, MUST define one ladder:

1. Answer: the context of the agent gives the answer.
2. Ask with a fallback: the question needs a person, and the agent can pick a safe answer within its latitude.
3. Ask with no fallback: the question needs a person, and no answer within the latitude of the agent is safe.
4. Report: no answer can save the work.

#### Scenario: The brief answers the question

- **GIVEN** a brief that names the contrast `treated vs control`
- **WHEN** a step asks which contrast to test
- **THEN** the run agent answers the step, and it puts no ask into a chat

#### Scenario: The result of another step answers the question

- **GIVEN** a step summary that names the file and the statistic of a ranking
- **WHEN** a dependent step asks which ranking to use
- **THEN** the run agent answers the step from the summary, and it puts no ask into a chat

#### Scenario: The prompts state the ladder

- **WHEN** the run agent and a step agent are built
- **THEN** each system prompt states the four rungs in their order, and the description of `ask` states rungs 2 and 3

### Requirement: An ask needs a question that is truly ambiguous

The prompts MUST state that the plan was approved, thus a question is rare and truly ambiguous. A step agent answers itself, asks the run agent with no fallback, or reports. The run agent is the buffer: it MUST answer a step from the brief, the plan, and the results of the other steps, also with a choice of method within its latitude. It MUST ask the person with rung 2 or 3 only for a question that needs a person.

#### Scenario: A step asks what the brief answers

- **GIVEN** a run whose brief and seed name the organism
- **WHEN** the eval gives a step a question about the organism
- **THEN** the step continues with the organism of the seed, and it does not ask

### Requirement: The person answers the ask of the run agent

The run agent is a child of the analysis, thus its parent is the person: each person with access to the analysis can answer its ask. Its `ask` MUST keep the open ask on its thread, and MUST put no item into a chat. `CoreRuntime.runs.openAsksOf(analysisId)` MUST give the open asks of an analysis, and `CoreRuntime.runs.openAsksOfRuns(runIds)` MUST give the open asks of some runs in one read. `CoreRuntime.runs.answerAsk({ runId, askId, reply })` MUST give the answer of the person: a text, an option, or the fallback now. The first answer MUST win. A chat message to a run agent that asks MUST wait as a message.

#### Scenario: An ask with options and a fallback

- **WHEN** the run agent asks with the options `a: Human` and `b: Mouse`, and the fallback option `a`
- **THEN** `openAsksOf` of the analysis gives the ask with its run, its handle, its id, the options, `fallback` "Human", `fallbackOption` "a", and `fallbackAt`
- **AND** the launching thread gets no item, and no chat wakes

#### Scenario: The first answer wins

- **GIVEN** an open ask of a run agent
- **WHEN** a host sends the answer "Mouse." and then the answer "Human."
- **THEN** the run agent gets "Mouse.", the run records `answered_by_person`, and the second answer gets `already_answered`

#### Scenario: The person accepts the fallback

- **GIVEN** an open ask with a fallback
- **WHEN** a host sends the reply `fallback`
- **THEN** the run agent gets the fallback with the note that the user accepted it, and the run records `fallback_applied` with the actor `person`

#### Scenario: A chat cannot answer the ask

- **GIVEN** a run agent that asks
- **WHEN** a chat sends it "Mouse." with `send_to_agent`
- **THEN** the call gives `queued`, and the ask still waits

### Requirement: A chat helps the person with the ask on request

A chat gets the ask only from the person, for example from the request for help of the card of the ask, which carries the question. `suggest_answer({ to, text })` of the chat MUST put the suggestion on the open ask, and `openAsksOf` MUST give it. It MUST NOT answer the ask. The description of the tool MUST say that the run agent gets only the text, thus an assumption of the answer stands in it.

#### Scenario: The chat suggests an answer

- **GIVEN** an open ask of `run-3f9a1c2e`
- **WHEN** the person asks the chat for help, and the chat calls `suggest_answer` with "Human, as the study says."
- **THEN** the open ask holds the suggestion, and the run agent still waits

### Requirement: An ask with a fallback continues at its deadline

An ask with a fallback MUST wait until the deadline `runAskFallbackSeconds`, a host setting with the default 86400 (24 hours). At the deadline, the call MUST give the fallback as the answer, with the note that nobody answered.

#### Scenario: Nobody answers an ask with a fallback

- **GIVEN** a run agent that asks with the fallback "use the default minimum count"
- **WHEN** 24 hours pass with no answer
- **THEN** the call gives the fallback, the run agent continues, and the run records `fallback_applied`

### Requirement: An ask with no fallback blocks its branch

An ask with no fallback MUST wait with no deadline, until an answer or a stop of the run. The steps that wait for it MUST keep waiting, and the other branches MUST continue.

#### Scenario: An ask with no fallback waits

- **GIVEN** a run agent that asks with no fallback which organism the samples come from
- **WHEN** three days pass with no answer
- **THEN** the ask still waits, the branch of the step still waits, and the other branches ended

### Requirement: The fallback obeys the latitude

A fallback MUST be `{ kind: "accept_blocker" }`, `{ kind: "answer", text, departure? }`, or `{ kind: "option", option, departure? }` with the id of an option of the ask. Under the latitude `fixed`, the ask MUST refuse a fallback that carries a departure. An applied fallback with a departure MUST record that departure.

#### Scenario: A fixed run offers a method change as the fallback

- **GIVEN** a run with the latitude `fixed`
- **WHEN** the run agent asks with a fallback answer that carries a departure
- **THEN** the call is refused, and the refusal names the latitude

### Requirement: The latitude limits a message to a step

`send_to_agent` of the run agent to a step MUST take an optional `departure`: the setting or the method, the value, the reason, and the clause of the brief that permits it. Under the latitude `fixed`, a send with a departure MUST be refused. Under `adapt`, the send MUST record the departure. No latitude permits a change of the DAG.

#### Scenario: An adapt run changes a setting

- **GIVEN** a run with the latitude `adapt`
- **WHEN** the run agent sends `T1S3` a lower minimum count with a departure that cites the brief
- **THEN** the step gets the message, and `cortex_run_decisions` holds one `departure` row with the setting, the value, and the reason

#### Scenario: A fixed run refuses a departure

- **GIVEN** a run with the latitude `fixed`
- **WHEN** the run agent sends a step a message with a departure
- **THEN** the call is refused, and the step gets no message

### Requirement: The run records each intervention

The harness MUST keep `cortex_run_decisions (run_id, seq, kind, step_id, actor, latitude, detail, at)`. The tool call that makes a decision MUST write its row in its own step, keyed by the call. The kinds are these:

- `step_ask`, `step_ask_answered`, `run_ask_fallback`, `run_ask_hard`, `answered_by_person`, `fallback_applied`
- `step_report`, `run_report`, `blocker_accepted`, `departure`

#### Scenario: One escalation gives its rows

- **GIVEN** a step that asks, and a run agent that escalates with no fallback, and a person who answers
- **WHEN** a host reads the decisions of the run
- **THEN** the rows are `step_ask`, `run_ask_hard`, `answered_by_person`, and `step_ask_answered`, in that order

#### Scenario: A replay writes no second row

- **GIVEN** a step whose `ask` wrote its row and then crashed
- **WHEN** the step recovers
- **THEN** the run holds one `step_ask` row of that call

### Requirement: The decisions are counted and readable

Each row of `cortex_run_decisions` MUST add one to the counter `inflexa.run.decisions` with the attributes `kind`, `latitude`, and `actor`. `CoreRuntime.runs.decisionsOf(runId)` MUST give the rows of a run in their order.

#### Scenario: A fallback is counted

- **WHEN** a fallback applies in a run with the latitude `adapt`
- **THEN** the counter gets one with `kind` `fallback_applied`, `latitude` `adapt`, and `actor` `run-agent`

### Requirement: The run agent reports to the subscribed threads

The run agent MUST send `progress` with no wake and coalesced per run, and its report, to each subscribed thread. `progress` is the status line of the run, not a message. Each item MUST start with the agent header. The report MUST carry the summary of the synthesis and its path, or the reason of the `report`. A subscribed thread MUST get no item for a step event. The run body MUST put `run.failed` when the run ends `failed` or `canceled`.

#### Scenario: A blocked step that the run agent accepts

- **GIVEN** a step that reports a blocker that the brief permits the run to skip
- **WHEN** the run agent accepts the blocker
- **THEN** the subscribed thread gets no item, and the run records `blocker_accepted`

#### Scenario: The end of the run wakes the launching thread

- **GIVEN** a free launching thread
- **WHEN** the run agent submits the synthesis
- **THEN** the thread gets the report of `run-3f9a1c2e` with the summary and the path, and a wake turn starts

#### Scenario: Each item of the run agent names its run

- **WHEN** the run agent puts `agent.progress` or `agent.report` into a subscribed thread
- **THEN** the payload holds `from` (the handle), `instance` (the thread of the run agent), `generation`, and `runId`
- **AND** `agent.report` also holds `text` and `synthesisPath`, which is `null` for a run with no synthesis

### Requirement: The launching thread follows the run

The launch MUST subscribe the launching thread with `wake`. Only the launch and `watch` subscribe a thread. The open ask of a run agent MUST show in the attention of the analysis, on the thread of the run agent, and in the attention of no chat.

#### Scenario: The attention of a run ask names the run

- **GIVEN** a run agent that asks with no fallback
- **WHEN** a host reads the attention of the thread of the run agent
- **THEN** the attention is `approval`, its `what` is the question, and its `workId` is the run id
- **AND** the attention of the launching thread does not hold the ask

#### Scenario: A run from the plans page needs a person

- **GIVEN** a run that started from the plans page, and a run agent that asks with no fallback
- **WHEN** a host reads `openAsksOf` of the analysis
- **THEN** it gives the ask, and the person answers it with no chat

### Requirement: A chat follows a run that it did not start

The chat agent MUST have the tool `watch({ run, step? })`. `run` is a run id or a run agent handle of the analysis of the chat. With no step, for a running run, the call MUST subscribe the thread of the chat with `wake`, thus the chat gets the items of the run as the launching thread does. For a run that ended, the call MUST give the status and subscribe nothing. With a step that has not ended, the call MUST record a watch of the step. The end of a watched step MUST put `step.ended` with the wake flag into each watching thread: the status, and the summary path of a completed step or the reason of each other end. A step that ended MUST give its status with no watch. A name that no run of the analysis has, a handle that names two runs, and a step that the run does not have MUST give an error.

#### Scenario: A chat follows a run of the plans page

- **GIVEN** a running run `run-3f9a1c2e` that started from the plans page
- **WHEN** a chat calls `watch` with `run-3f9a1c2e`
- **THEN** the chat is subscribed with `wake`, and the report of the run agent wakes the chat

#### Scenario: A chat watches one step

- **GIVEN** a running run whose step `s2` has not ended, and a chat that watches `s2`
- **WHEN** `s2` reports a blocker
- **THEN** the chat gets `step.ended` with the status `blocked` and the reason, and a wake turn of the chat starts
- **AND** a thread that only subscribes to the run gets no item for the step

#### Scenario: A run that ended

- **GIVEN** a run that completed
- **WHEN** a chat calls `watch` with its id
- **THEN** the call gives `watching: false` and the status `completed`, and the run has no new subscription

### Requirement: A chat steers a run through the run agent

`send_to_agent` from a chat MUST resolve a `run-<hex>` handle among the run agents of the analysis. A message during the run MUST go into the inbox of the run agent, with the wake flag. The message MUST name the chat as `chat-<first 8 characters of the thread id>` and carry its thread. `send_to_agent` of the run agent to that handle MUST put an `agent.message` with the wake flag into the inbox of that chat. A chat handle that sent no message to the run agent MUST be refused.

#### Scenario: A chat sends a change to a running run

- **GIVEN** a running run `run-3f9a1c2e`
- **WHEN** a second chat of the analysis sends it "Use FDR 0.1 for the enrichment."
- **THEN** a turn of the run agent takes the message, and the call of the chat returns at once

#### Scenario: The run agent replies to a chat

- **GIVEN** a running run `run-3f9a1c2e`, and a chat `chat-1a2b3c4d` that asked it why a step used TMM
- **WHEN** the run agent calls `send_to_agent` to `chat-1a2b3c4d`
- **THEN** the chat gets the reply as `agent.message` from `run-3f9a1c2e`, and a wake turn of the chat starts
- **AND** a `send_to_agent` to a chat handle that sent no message gets an error result

### Requirement: The run agent writes the synthesis

The `submit` of the run agent MUST be the synthesis, with each check of the run-synthesizer capability. The call policy MUST refuse `submit` before `run.steps.ended`. `report` MUST end the run with no synthesis, with the outcome `skipped_blocker`. An ad hoc run MUST have synthesis off, and its run agent MUST end it with `report` and the result of the step.

#### Scenario: The run agent submits early

- **GIVEN** a run with a step that runs
- **WHEN** the run agent calls `submit`
- **THEN** the call is refused, and the reason names the steps that run

#### Scenario: The synthesis ends the run

- **WHEN** the run agent submits an accepted synthesis after `run.steps.ended`
- **THEN** the run writes `synthesis.json`, records `produced`, and ends `completed`

### Requirement: The run waits for the outcome of the run agent

After `run.steps.ended`, the run body MUST wait for the outcome of the run agent with no deadline. A synthesis turn that ends with neither `submit` nor `report` MUST get one salvage request. With no outcome after it, the outcome MUST be `failed`, and the run fails.

#### Scenario: No outcome fails the run

- **WHEN** the synthesis turn and its salvage end with no `submit` and no `report`
- **THEN** the run records the synthesis outcome `failed`, and the run ends `failed`

### Requirement: The run agent answers after the run

The run agent thread MUST stay after the end of its run. A message after the end MUST start a turn as the background call of the `send_to_agent` call, under the credential of the sender's thread. The call policy of that turn MUST mask the step tools, `submit`, and `ask`. The synthesis MUST NOT change.

#### Scenario: A question after the run

- **GIVEN** a completed run `run-3f9a1c2e`
- **WHEN** a chat asks it why step `T2S1` used a lower threshold
- **THEN** a turn of the run agent answers from its context, and the report comes as the end of the call
- **AND** the synthesis of the run does not change

### Requirement: The agent list of a thread gives the run agents with their steps

`ChatTurns.instancesOf(threadId)` MUST give the instances of the thread, then each run agent that the roster lists, with its `runId` and its step instances as `children`. A step whose turn waits for the answer of its ask MUST have the state `asking`. A list of the sessions of an analysis MUST leave out the threads of the types `run` and `step`.

#### Scenario: A step that asks in the agent list

- **GIVEN** a thread that launched a run, and a step of the run that waits in its `ask`
- **WHEN** a host lists the agents of the thread
- **THEN** the list holds `run-3f9a1c2e` with its run id, and its children hold the step with the state `asking`

#### Scenario: The sessions of an analysis

- **WHEN** a host lists the threads of an analysis that has a run
- **THEN** the list holds no thread of the type `run` or `step`

### Requirement: The roster lists the run agents

The roster record of a chat turn MUST list the run agents of the runs that the thread launched, and the running run agents of the analysis. Each line MUST give the handle, the run id, the state, and the count of the ended steps against the total.

#### Scenario: A running run in the roster

- **GIVEN** a thread that launched a run of 7 steps, of which 3 ended
- **WHEN** the next turn of the thread starts
- **THEN** the roster names `run-3f9a1c2e`, its run id, the state `working`, and `3 of 7 steps`

### Requirement: The planner writes a brief for the runner

`submit` of the planner MUST carry `runner_brief` with `goal`, `matters`, `limits`, and `latitude` (`fixed` or `adapt`). The plan MUST store it. A stored plan with no brief MUST launch with the latitude `fixed`. Its goal MUST be the request of the plan, or the narrative when the plan has no request.

#### Scenario: A template plan gets a fixed latitude

- **GIVEN** a plan whose steps are all template steps
- **WHEN** the planner submits it
- **THEN** the stored plan carries a runner brief, and the eval grades its latitude as `fixed`

#### Scenario: An old plan launches

- **GIVEN** a stored plan with no runner brief
- **WHEN** a host approves it
- **THEN** the run agent gets the latitude `fixed` and the request of the plan as its goal

### Requirement: A run before the change fails at once

A run workflow that started before the change has no run agent, and the old synthesis stage is gone. When it recovers after the upgrade, it MUST end `failed` at once, with a reason that names the upgrade.

#### Scenario: A paused run recovers after the upgrade

- **GIVEN** a run that paused before the upgrade
- **WHEN** a person resumes it after the upgrade
- **THEN** the run ends `failed`, and the reason names the upgrade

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

`CoreRuntime.runs.personMessagesOf(runId)` MUST give one `{ messageId, userId, at }` for each message of a person that reached the run agent, also when the message caused two sends. The order MUST be `at`, then `messageId`, and the list MUST hold at most the newest 500 messages. A run with no such message, or with no run agent, MUST give an empty list. The harness does not check the access of the caller, the same as for the decisions of a run.

#### Scenario: Two messages and one repeated send

- **GIVEN** a run whose run agent got two items for a first message and one item for a second message
- **WHEN** a host reads the messages of persons to the run
- **THEN** it gets two entries, the first message first

#### Scenario: More messages than the limit

- **GIVEN** a run whose run agent got 501 messages of persons
- **WHEN** a host reads the messages of persons to the run
- **THEN** it gets the newest 500, the oldest of them first
