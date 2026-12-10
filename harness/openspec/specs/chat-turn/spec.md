# chat-turn Specification

## Purpose
The harness runs the whole chat turn for each host. A turn stores its opening and its context records after the user message, stores each round when it completes, and closes with one outcome.

## Requirements

### Requirement: A turn stores its opening before the first model request

Before the first model request of a turn, the turn MUST write its opening in one transaction. The opening holds the turn-start marker, the user message when the turn has one, and each context record that the loop sent with it. The same transaction MUST add the turn record with the status `open`. When that write fails, the next write of the turn stores the opening first.

The turn MUST NOT write the opening before the run. It MUST give the loop the user message and its context records as `turnInput` (see the harness-agent-loop capability). The round sink gets them as one round, directly before the first request. Thus the stored thread holds each message in the order that the harness sent it.

A turn with the origin `notification` has no user message. Its opening holds the turn-start marker, the items that started it, and the context records.

A turn-start compaction comes before the opening. After a turn-start summary, the opening holds the user message and no context record, because the records after the marker restate the context. When the exchange gives no summary, the opening keeps its context records. A mid-turn compaction before the first request comes directly after the opening.

A turn that ends before the loop sent its user message MUST store no user message and no turn record. An abort or a throw during the turn-start compaction ends a turn at that point. The result then carries `opened: false`.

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

- **GIVEN** a `conversation` thread whose last reply carries input tokens over the turn-start budget, and an exchange that gives a summary
- **WHEN** a turn runs
- **THEN** the thread holds the exchange, the summary marker and its records, and then the user message, in this order
- **AND** the turn record starts at the user message

#### Scenario: A mid-turn compaction request comes after the opening

- **GIVEN** a `report` thread whose last reply carries input tokens over the budget of the turn
- **WHEN** the turn sends its first model request
- **THEN** that request ends with the opening and then the compaction request, and the store holds the opening already

#### Scenario: A turn that ends in the turn-start compaction stores no opening

- **GIVEN** a turn whose signal aborts during the turn-start exchange
- **WHEN** the turn ends
- **THEN** the thread holds the exchange and no user message of the turn
- **AND** no turn record exists for the turn, and the result carries `opened: false`

#### Scenario: A wake turn opens with no user message

- **GIVEN** a `call.done` item that starts a turn on a free thread
- **WHEN** the turn stores its opening
- **THEN** the rows hold the turn-start marker with the origin `notification`, the item as a synthetic message, and no user row
- **AND** the turn record is `open`

### Requirement: The per-turn context is a record after the user message

The preparation MUST put the per-turn context after the user message of the turn, as `user` messages. Each message is a context record of one kind:

- `analysis-context`: the analysis context of the host, when it is not null and not empty.
- `run-activity`: the Run Activity render.
- `agent-roster`: the roster of the agent instances of the thread, when the thread has an instance (see the agent-instances capability).
- `working-memory`: the working-memory render. A `report` thread gets no record of this kind.

The order of the records MUST be: analysis context, run activity, agent roster, working memory. The text of a record MUST start with the tag of its kind in square brackets, on its own line. An empty working memory MUST give a record that states that the memory is empty.

A record MUST NOT be a `system` message. The agent writes the working memory from data that it read, and the harness does not trust that data. Also, Claude Sonnet 5 refuses a `system` message inside the conversation.

The preparation MUST add a record of a kind only in two conditions:

- The history window holds no record of that kind.
- The hash of the new text differs from the hash of the latest record of that kind in the window.

Thus a turn with no change adds no record, and the prefix of the next request stays byte-identical to the stored rows.

A record carries its kind and its hash in the harness namespace, and it is a synthetic message (see the ai-sdk-message-storage capability). Thus it opens no turn, and the display skips it.

#### Scenario: A first turn gets each record after the user message

- **GIVEN** a `conversation` thread with no stored record, and a host with no analysis context
- **WHEN** a turn is prepared
- **THEN** the messages end with the user message, then the run-activity record, then the working-memory record

#### Scenario: A turn with no change adds no record

- **GIVEN** a thread whose last turn stored each kind of record, and no later change of the run activity or the working memory
- **WHEN** the next turn is prepared
- **THEN** the messages end with the user message, and each earlier message is byte-identical to its stored row

#### Scenario: A changed memory adds one record

- **GIVEN** a thread whose last turn stored each kind of record, and a working memory that changed after that turn
- **WHEN** the next turn is prepared
- **THEN** the messages end with the user message and one working-memory record with the new render

#### Scenario: An evicted record is added again

- **GIVEN** a thread whose history window no longer holds a working-memory record
- **WHEN** a turn is prepared
- **THEN** the turn adds a working-memory record, although the memory did not change

#### Scenario: A report turn gets no working-memory record

- **WHEN** a turn is prepared on a `report` thread
- **THEN** the turn adds no working-memory record

#### Scenario: An empty memory replaces an old copy

- **GIVEN** a thread whose window holds a working-memory record with entries, and a working memory that is now empty
- **WHEN** the next turn is prepared
- **THEN** the turn adds a working-memory record that states that the memory is empty

### Requirement: The turn stores each round when it completes

The turn MUST give `runLoop` a round sink. For each round, the sink MUST store the messages of the round and the display projection of the round in one transaction. The display projection holds the parts that the frames of the round in the stream of the turn carry. The two rounds of a compaction obey their own rule (see "The chat turn stores each compaction round").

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

- **GIVEN** a turn whose root loop compacts between two rounds
- **WHEN** the turn ends
- **THEN** the thread holds the first round, the exchange, the marker with its records, and the second round, in this order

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

### Requirement: A turn closes with one outcome

A turn MUST have one status: `open` while it runs or waits in a pause, then `done`, `aborted`, or `failed`. The close MUST set the status one time, in the transaction that stores the last rows of the turn.

The turn MUST select the status from the run:

- A run that returns with the finish reason `aborted` is `aborted`.
- A run that returns with the finish reason `length` is `failed`. The loop continued the reply one time already, thus the reply stopped at the output limit two times. The reason is "The reply of the model stopped at its output limit two times.", and the code is `output_limit`. The note of the failure shows the reason to the person.
- A run that returns with a different finish reason is `done`. This includes the finish reasons `content-filter`, `max_iterations`, and `denied`.
- A run that throws an `AbortError` while the turn is stopped is `aborted`.
- A run that throws a different error is `failed`.

The close MUST store the usage rollup of the turn and its duration on the turn record. A rollup that reports no quantity is stored as absent. The duration counts from the start time that the host gives, or from the start of the workflow when the host gives none.

A turn whose workflow is canceled closes as `aborted` through the stop of the host. When the write of the close fails, the record stays `open`, and the result carries the store error.

#### Scenario: A clean turn closes as done

- **GIVEN** a turn whose model answers in text after one tool round
- **WHEN** the turn ends
- **THEN** the turn record is `done`, with the rollup of the turn and its duration

#### Scenario: A filtered reply closes as done

- **GIVEN** a turn whose model stops with the finish reason `content-filter`
- **WHEN** the turn ends
- **THEN** the turn record is `done`, and the outcome carries the finish with that reason

#### Scenario: A reply at the output limit two times closes as failed

- **GIVEN** a turn whose model replies two times with only reasoning, and each reply ends with the finish reason `length`
- **WHEN** the turn ends
- **THEN** the turn record is `failed` with the output limit reason, the code is `output_limit`, and the thread holds the note of the failure

#### Scenario: An interrupt closes as aborted

- **GIVEN** a turn that the user stops before the model gives output
- **WHEN** the turn ends
- **THEN** the thread holds the opening, and the turn record is `aborted`

#### Scenario: A thrown abort closes as aborted

- **GIVEN** a turn whose run throws an `AbortError` after the user stops the turn
- **WHEN** the turn ends
- **THEN** the turn record is `aborted`, and the result carries no failure

### Requirement: A failed turn tells the model what occurred

A turn workflow pauses on a cause of a pause, and it does not fail (see the `work-pause` capability). A turn with no workflow cannot pause, thus it fails on each failure. When a turn fails, the close MUST append a failure note after the stored rounds. The note is a synthetic record message, thus it opens no turn, and the display shows it as a `system` message. The note MUST give the reason of the failure. It MUST also state that the rounds before it ran.

The reason MUST be a short text that the harness makes from the class of the error:

- A `suspend` error gives the suspend reason of the host, for example `payment_required`.
- An `auth` provider error gives a fixed text that the model endpoint refused the credential.
- A different provider error gives a fixed text that the model request failed.
- A different error gives a fixed text that the turn stopped on an internal error.

The reason MUST NOT hold the message of the error. An error message can hold a secret or a path of the host, and each later turn sends the note to the model provider.

Before the turn stores the last round, the loop answers each unanswered tool call of that round with the not-run result (see the harness-agent-loop capability). Thus the next turn continues from the stored rounds.

The result MUST carry the error as `cause`.

#### Scenario: A 401 keeps the work and adds a note

- **GIVEN** a turn with no workflow whose third model request fails with an `auth` provider error
- **WHEN** the turn ends
- **THEN** the thread holds the opening, two rounds, and a note with the credential reason, and the turn record is `failed` with the same reason

#### Scenario: A suspend error gives the reason of the host

- **GIVEN** a turn with no workflow whose model request fails with a `suspend` error with the reason `payment_required`
- **WHEN** the turn ends
- **THEN** the note and the turn record give the reason `payment_required`, and the status of the analysis does not change

#### Scenario: A suspend error pauses a turn workflow

- **GIVEN** a turn workflow whose model request fails with a `suspend` error with the reason `payment_required`
- **WHEN** the turn gets the failure
- **THEN** the turn waits in `paused`, the thread holds no failure note, and the status of the analysis does not change

#### Scenario: The note holds no error text

- **GIVEN** a turn that fails with an error whose message holds a URL and a key
- **WHEN** the turn ends
- **THEN** the note and the turn record hold the fixed reason, and no part of the error message

#### Scenario: The next turn continues from the stored rounds

- **GIVEN** a thread whose last turn failed after two rounds
- **WHEN** the next turn is prepared
- **THEN** its messages start with each stored row of the failed turn, byte-identical, the note included

### Requirement: The root loop of a chat turn caches its prefix for 1 hour

The chat turn MUST run the root conversation loop with the cache policy `{ ttl: "1h" }`, through `RunAgentOptions.promptCache`. A host MUST be able to pass a different policy with the optional parameter `promptCache`, for example `{ ttl: "5m" }` or `"off"`.

A person can reply 5 to 60 minutes after the last reply. A 1-hour entry stays in the cache for that gap, and a 5-minute entry does not. A 1-hour write costs 2 times the base input price, and a 5-minute write costs 1.25 times.

The policy rides on the run, not on the provider configuration. Thus it reaches only the root loop, and each loop takes its policy from its own run options. Each other loop MUST keep `DEFAULT_PROMPT_CACHE`, which is 5 minutes:

- the planner
- the analogy report
- each workflow loop

The requests of such a loop start less than 5 minutes apart, thus a 1-hour write would cost more than it saves.

#### Scenario: The root loop writes 1-hour entries

- **GIVEN** a turn whose host passes no cache policy
- **WHEN** the root loop sends a request
- **THEN** the system prompt and the last message of the request carry the 1-hour cache directive

#### Scenario: A host policy wins

- **GIVEN** a host that passes `promptCache: { ttl: "5m" }` to the turn
- **WHEN** the root loop sends a request
- **THEN** the request carries the 5-minute cache directive

#### Scenario: A sub-agent loop keeps 5 minutes

- **GIVEN** a turn whose tool runs the planner
- **WHEN** the planner loop sends a request
- **THEN** the request carries the 5-minute cache directive

### Requirement: The root loop of a chat turn compacts the conversation

The chat turn MUST give the root loop a compaction policy when the agent of the thread declares compaction rules, `AgentDefinition.compaction` (see the harness-agent-loop capability). The budgets MUST come from those rules. An agent with no rules gets no policy, and its conversation never compacts. The chat turn MUST NOT take a budget from the host.

The agents of a chat thread declare these rules:

- The conversation agent has a turn-start budget of 200,000 tokens, and a budget of 200,000 tokens during a turn.
- The report session agent has no turn-start budget, and a budget of 250,000 tokens during a turn. A report session is one long turn that holds page captures.

The budgets apply to the input tokens that the provider reports for a request.

When the provider gives the context window of the model, the window sets the budgets:

- The budget during a turn is 90% of the window. A compaction during a turn stops the work of the turn, thus it is a fail-safe.
- The turn-start budget is the declared turn-start budget, but not more than 75% of the window.
- When the provider gives no window, the declared budgets apply.

The chat turn MUST add the mechanism of the policy to the rules:

- The exchange uses the model of the turn, and it streams no text delta to the surface.
- The turn selects the variant of the exchange from the declared tools of the agent.
- On a `conversation` thread, the agent declares `update_working_memory`. The mask lets only that tool run, and the request asks for the memory edits first.
- A `report` thread reads a frozen copy of working memory, and its agent declares no `update_working_memory`. Its mask is `"none"`, and its request has only the summary step.
- The request of a `conversation` thread asks for a summary in plain text. The summary leaves out each fact that a memory edit accepted, and it carries each fact that the memory refused. The request gives the number of replies that the memory edits can use.
- The request of a `report` thread asks for a summary in plain text that leaves out what working memory holds.
- A `report` thread keeps its first turn, the seed, in front of each view.

The summary gives these facts:

- the last request of the person in its exact words
- on a `report` thread, the goals and each change that the person made to the brief
- the decisions, with their reasons
- the approaches that failed or that the person ruled out, with the reasons
- the open questions
- the file paths, the run ids, and the other exact values that the work uses
- the state of the work in progress

A mid-turn compaction puts the user message of the turn before the marker. Thus the summary carries that request. A turn-start compaction comes before the user message of the turn. Thus the next request carries that message in its exact words, after the summary.

After a marker, the turn MUST add a record of each kind that the new view holds no copy of. It MUST also add a record of each kind whose hash differs from the latest copy in the new view. After a summary marker, the new view holds no copy. Thus each kind comes back: the analysis context when it exists, the run activity, and the working memory on a `conversation` thread.

The sub-agent loops of the turn MUST get no policy.

#### Scenario: A small thread does not compact

- **GIVEN** a thread whose last reply carries 10,000 input tokens of its request
- **WHEN** a turn runs
- **THEN** no exchange runs, and the thread holds no marker

#### Scenario: A conversation thread compacts at the turn start by the reported tokens

- **GIVEN** a `conversation` thread whose last reply carries 160,000 input tokens of its request
- **WHEN** a turn runs
- **THEN** a turn-start compaction runs before the user message joins the conversation
- **AND** its summary marker carries the trigger `turn-start`
- **AND** the first task request holds the summary marker, the context records, and then the user message

#### Scenario: A report thread runs no turn-start compaction

- **GIVEN** a `report` thread whose last reply carries 240,000 input tokens of its request
- **WHEN** a turn runs
- **THEN** no exchange runs

#### Scenario: An agent with no rules does not compact

- **GIVEN** a thread whose agent declares no compaction rules, and whose last reply carries 500,000 input tokens of its request
- **WHEN** a turn runs
- **THEN** the root loop gets no policy, and no exchange runs

#### Scenario: The summary does not reach the surface

- **GIVEN** a turn whose root loop compacts
- **WHEN** the exchange replies with a summary
- **THEN** the emit sink of the host gets no text delta of the summary

#### Scenario: The working memory follows the summary

- **GIVEN** a `conversation` thread whose exchange adds a constraint to working memory
- **WHEN** the root loop sends the request after the marker
- **THEN** the request holds the summary marker and, after it, the context records, and the working-memory record holds the constraint

#### Scenario: A report turn keeps the seed and adds no working-memory record

- **GIVEN** a `report` thread whose root loop compacts
- **WHEN** the root loop sends the request after the marker
- **THEN** the request starts with the seed and then the summary marker, and no working-memory record follows the marker

#### Scenario: A report exchange runs no tool

- **GIVEN** a `report` thread whose root loop compacts
- **WHEN** the exchange calls a tool of the report agent
- **THEN** the tool does not run, and the call gets the error result of the mask `"none"`
- **AND** the request of the exchange has no memory step

#### Scenario: A sub-agent loop does not compact

- **GIVEN** a turn whose tool runs the planner
- **WHEN** a request of the planner loop reports input tokens over the budget of the turn
- **THEN** the planner loop runs no exchange

### Requirement: The chat turn stores each compaction round

The round sink of the turn MUST store the two rounds of a compaction, each in one transaction: the exchange, and then the marker with its records. The exchange MUST carry no display projection. The marker round MUST carry the divider of the marker on the row of the marker (see the harness-thread-history capability).

The turn record, the paged read of whole turns, and the tail retract read the user message as the first row of a turn. Thus the sink MUST write the rounds of a turn-start compaction with `appendTurn`, before the opening, with no turn record. The turn opens at the user message, after those rounds.

The display recorder MUST NOT take the text of an exchange message as the text of a round. Thus the summary never shows as a reply of the assistant, live or after a reload.

After a marker round, the recorder MUST give the later rounds of the turn a new assistant id. The divider separates the rounds before it from the rounds after it. Thus the replay gives two assistant messages, and the two must not share an id. The stream announces the new id before the next event (see the chat-frame-translation capability).

The rows of a mid-turn compaction belong to the turn that made them. A tail retract removes them with that turn, and the view then goes back to the previous marker. The rows of a turn-start compaction come before the user message of the turn. Thus a tail retract of that turn keeps them, and a turn-start summary stays in the view. The host makes no new call for a compaction.

#### Scenario: A reload shows the divider between two rounds

- **GIVEN** a turn that compacts between its first and its second round
- **WHEN** `loadAll` reads the thread and the transcript replay runs
- **THEN** the replay gives the user message, an assistant message, the divider, and an assistant message
- **AND** the two assistant messages carry two different ids

#### Scenario: A reload shows a turn-start divider before the user message

- **GIVEN** a turn that starts with a turn-start compaction with a summary
- **WHEN** `loadAll` reads the thread and the transcript replay runs
- **THEN** the replay gives the divider, then the user message of the turn, and then its assistant message

#### Scenario: The summary is not a reply

- **GIVEN** a turn that compacts with a summary
- **WHEN** the transcript replay runs
- **THEN** no assistant message of the replay holds the text of the summary

#### Scenario: The next turn starts from the summary

- **GIVEN** a `conversation` thread whose last turn compacted
- **WHEN** the next turn is prepared
- **THEN** its history starts with the summary marker and its records, and then the later rounds

#### Scenario: A retract removes the mid-turn compaction of the last turn

- **GIVEN** a thread whose last turn did a mid-turn compaction after an earlier summary marker
- **WHEN** `retractLastTurn` removes the last turn
- **THEN** no row of the exchange or of the new marker remains, and the next turn starts from the earlier summary marker

#### Scenario: A retract keeps the turn-start compaction of the last turn

- **GIVEN** a thread whose last turn started with a turn-start compaction with a summary
- **WHEN** `retractLastTurn` removes the last turn
- **THEN** the rows of the exchange and of the marker remain, and the next turn starts from that summary marker

### Requirement: A chat turn opens before it runs

The harness MUST give an open call that takes the session and `{ analysisId, threadId, userInput }`. It MUST open the thread, resolve the agent of the thread type, and put the message into the inbox of the thread. When the thread has no turn, it MUST claim the thread and start the turn workflow. The workflow stores the opening. The open MUST give one of these results:

- `prepare_failed`, `not_found`, or `agent_unresolved`
- `started`, with the turn id and the resolved agent
- `queued`, with the id of the turn that runs on the thread and the id of the item

A refusal MUST come back before the turn writes a row or a turn record. Thus a host can answer a refusal before it reads a stream.

The open MUST make an absent thread as a `conversation` thread of the analysis of the turn, with a title from the user input. Thus a host needs no other call to make a thread. The open MUST give `not_found` for a thread that a different analysis owns, live or archived. It MUST also give `not_found` for an archived thread of the same analysis. The open MUST NOT restore an archived thread. When the open cannot make or read the thread, the result MUST be `prepare_failed`.

#### Scenario: A thread of a different analysis is refused at the open

- **GIVEN** a thread that a different analysis owns
- **WHEN** a host opens a turn on it
- **THEN** the result is `not_found`, and the thread holds no row and no turn record of the turn

#### Scenario: An absent thread is made at the open

- **GIVEN** no thread with the id of the turn
- **WHEN** a host opens a turn on that id
- **THEN** the analysis of the turn owns a new `conversation` thread with that id, and its title comes from the user input

#### Scenario: An archived thread of a different analysis is refused at the open

- **GIVEN** an archived thread that a different analysis owns
- **WHEN** a host opens a turn on it
- **THEN** the result is `not_found`, and the thread holds no row and no turn record of the turn
- **AND** the thread stays archived, and a different analysis still owns it

#### Scenario: An archived thread of the same analysis is refused at the open

- **GIVEN** an archived thread of the analysis of the turn
- **WHEN** a host opens a turn on it
- **THEN** the result is `not_found`, and the thread holds no row and no turn record of the turn
- **AND** the thread stays archived

#### Scenario: A failed make of the thread fails the open

- **GIVEN** no thread with the id of the turn, and a store that fails the make of the thread
- **WHEN** a host opens a turn on that id
- **THEN** the result is `prepare_failed`, and no turn runs

#### Scenario: A message to a busy thread is queued

- **GIVEN** a thread with a turn that runs
- **WHEN** a host opens a turn on that thread
- **THEN** the result is `queued` with the id of the running turn, and the running turn takes the message at its next boundary

### Requirement: The harness sets the provenance of the root agent of a chat turn

The host MUST give the session of a turn with no provenance. The harness MUST set the provenance of the session to the id of the resolved agent, with a call path that holds only that id. Thus the billing headers, the usage records, and the provenance events of the turn carry the id of the agent that ran it.

#### Scenario: A report thread runs under the id of the report agent

- **GIVEN** a thread of the type `report`, and a resolver that gives the report agent for that type
- **WHEN** a host opens the turn and runs it
- **THEN** the open turn gives the report agent, and each usage record of the run carries the id of that agent

### Requirement: The display of the user message holds the sanitized text

The display projection of the user message MUST hold the same sanitized text as the model message. Thus the stored display never holds a secret that the redaction removed from the model message.

#### Scenario: A pasted key does not reach the stored display

- **GIVEN** a user input that holds an API key
- **WHEN** a turn stores its opening
- **THEN** the stored display of the user message holds the redacted text, and not the key

### Requirement: The harness runs the whole chat turn

The harness MUST give one app function that runs one chat turn from the user input to the outcome. It MUST prepare the turn, resolve the agent of the thread type, and store the opening. Then it MUST run the loop with a round sink, and close the turn with its outcome. A host MUST NOT run these steps itself.

The preparation MUST obey the thread rules of the open of a chat turn. It MUST make an absent thread. It MUST give `not_found` for a thread of a different analysis, live or archived. It MUST also give `not_found` for an archived thread of the same analysis. It MUST give `prepare_failed` when it cannot make or read the thread.

#### Scenario: A host runs a turn with one call

- **WHEN** a host runs a turn with its emit sink, its signal, and the user message
- **THEN** the thread holds the opening, each round, and a closed turn record, and the host wrote no row itself

#### Scenario: A refused thread type writes nothing

- **GIVEN** a thread whose type has no registered agent
- **WHEN** the host runs a turn on it
- **THEN** the result is `agent_unresolved` with the thread type, and the turn wrote no row

#### Scenario: A thread of a different analysis is not found

- **GIVEN** a thread that a different analysis owns
- **WHEN** the host runs a turn on it
- **THEN** the result is `not_found`, and the thread did not change

#### Scenario: An archived thread of a different analysis is not found

- **GIVEN** an archived thread that a different analysis owns
- **WHEN** the host runs a turn on it
- **THEN** the result is `not_found`, the thread did not change, and no model request was sent

#### Scenario: An archived thread of the same analysis is not found

- **GIVEN** an archived thread of the analysis of the turn
- **WHEN** the host runs a turn on it
- **THEN** the result is `not_found`, the thread did not change, and it stays archived

### Requirement: A host gives only its transport values

A host MUST give only these values for a turn: the session, the emit sink of its surface, the abort signal, the author of the user message, and the start time. It can also give a cache policy for the root loop. The harness MUST make the model, the text stream, the usage recorder, and the approval binding of the turn from its own runtime.

#### Scenario: The conversation agent is recorded with no host wiring

- **WHEN** a host runs a turn and gives no usage recorder
- **THEN** each model call of the turn reaches the usage recorder of the runtime

### Requirement: A turn gives one result

The function MUST give one of these results:

- `prepare_failed`, with the cause
- `not_found`
- `agent_unresolved`, with the thread type
- `ran`, with the outcome and the final text. It also gives the duration, the turn usage, and a store error when there is one.
 A turn that ends before the run writes no row and no turn record.

#### Scenario: A failed preparation

- **WHEN** the preparation of a turn throws
- **THEN** the result is `prepare_failed` with the cause, and the turn wrote no row

### Requirement: A chat turn runs as a workflow

After its opening, a chat turn MUST run as a DBOS workflow. The workflow id MUST be the turn id. The workflow input MUST hold the ids and the settings of the turn: the turn, the analysis, the thread, the user, the thread type, the author, the start time, and the cache policy. It MUST hold the user text after the sanitization of the opening. It MUST NOT hold the history or a credential of a request. The first step of the workflow MUST load the view of the conversation.

#### Scenario: A crash during a tool round

- **GIVEN** a turn whose root agent completed one model call and one tool call, and then the host stopped
- **WHEN** the host starts again
- **THEN** the turn continues from the checkpoints, the tool does not run again, and the turn ends with one outcome

#### Scenario: The input holds no credential

- **WHEN** a host starts a turn with a session that holds a credential
- **THEN** the stored input of the turn workflow holds no part of that credential

### Requirement: A turn reads the live credential of its host

The harness MUST get the credential of a turn from a function that the host gives, by the thread id and the turn id. The turn MUST ask before each model request. A sub-agent of the turn MUST ask for the credential of its root thread. A background call MUST ask for the credential of its thread. When the function gives no credential, the request MUST NOT run, and the turn MUST pause with the cause `credential` (see the `work-pause` capability). After the resume, each later call of the turn MUST use the credential that the resume put. The `auth` of the session of a turn or of a sub-agent MUST read the credential at each read, also through a copy of the session. Thus a session that a loop or a sub-agent body copied before the resume also reads the credential that the resume put.

#### Scenario: A recovered turn of a host with a fixed credential

- **GIVEN** a host whose function gives the same credential for each turn
- **WHEN** a turn of that host recovers after a restart
- **THEN** the turn continues, and it ends with one outcome

#### Scenario: A recovered turn with no credential

- **GIVEN** a turn that ran when its host stopped, and a host function that gives no credential after the restart
- **WHEN** the host starts again and DBOS recovers the turn
- **THEN** the turn makes no model call, it waits in `paused` with the cause `credential`, and its record stays `open`

#### Scenario: A resume gives the credential

- **GIVEN** a turn that waits in `paused` with the cause `credential`
- **WHEN** a host resumes the turn with a session that holds a credential
- **THEN** the turn sends its model request with that credential, and it ends with one outcome

#### Scenario: A resume gives the credential to a recovered sub-agent

- **GIVEN** a sub-agent of a turn that recovered with no credential, and that waits in `paused` with the cause `credential`
- **WHEN** a host resumes the turn with a session that holds a credential
- **THEN** the sub-agent sends its model request with that credential, and the turn ends with one outcome

#### Scenario: A resume replaces an expired credential

- **GIVEN** a turn whose request headers hook refuses the expired credential of the turn, and that waits in `paused` with the cause `credential`
- **WHEN** a host resumes the turn with a session that holds a new credential
- **THEN** the next model request of the turn uses the new credential

#### Scenario: A background call after its turn reads the credential of the thread

- **GIVEN** a promoted sub-agent whose turn ended, and a host function that gives a credential for the thread
- **WHEN** the sub-agent sends its next model request
- **THEN** the request carries that credential

### Requirement: One turn runs on a thread at a time

The harness MUST run at most one turn on a thread at a time. A message for a thread with a running turn MUST go to that turn through the inbox, and the open MUST give `queued`. The claim and the release of a thread MUST lock the row of the thread. Thus no two turns run on one thread, and no message stays on a free thread without a turn.

#### Scenario: A second message during a turn

- **GIVEN** a thread with a turn that runs
- **WHEN** the host opens a second turn on that thread
- **THEN** the result is `queued`, no second turn runs, and the running turn takes the message

#### Scenario: A message at the release

- **GIVEN** a turn that releases its thread, and a message that arrives at the same time
- **WHEN** both complete
- **THEN** one turn holds the message: the turn that released, before its release, or a new turn

### Requirement: A host stops a turn by its id

A host MUST be able to stop a turn by its id. The process that runs the turn MUST stop the turn through the abort path of the loop. Thus the turn closes as `aborted`, with the partial text and the interruption note. When no process of the host runs the turn, the stop MUST cancel the workflow and close the turn record as `aborted`. The stop MUST NOT stop a background call of the turn, and it MUST NOT cancel a promoted child. The items that the turn did not take stay `new`, and the thread is released.

#### Scenario: A stop during the reply

- **WHEN** a host stops a turn while its reply streams
- **THEN** the turn record is `aborted`, the thread holds the partial reply with the interruption note, and the stream ends with a `finish` frame

#### Scenario: A stop keeps the background calls

- **GIVEN** a turn with a promoted call
- **WHEN** a host stops the turn
- **THEN** the turn record is `aborted`, and the call continues until its own end

### Requirement: Each write of a turn is safe to run again

The round writes, the close, and the rows of a compaction MUST be keyed by the turn and the round. A write that runs again after a crash MUST NOT store a row two times. The id and the duration of a compaction MUST come from the checkpoints of the turn.

#### Scenario: A crash after a round write

- **GIVEN** a round write that committed, and then the host stopped before its checkpoint
- **WHEN** the turn recovers and the write runs again
- **THEN** the thread holds each row of the round one time

### Requirement: A host reads the outcome of a turn

The harness MUST give the outcome of a turn by its id when the workflow of the turn ends: the status, the duration, the stop reason, the usage, and whether the opening landed. A failed turn MUST give a scrubbed text and a machine code, and its `error` frame MUST carry the same code. The code MUST be `provider` for a provider error with no cause of a pause, and `internal` for each other error. A turn with no workflow cannot pause, thus it also gives the suspend reason of the host, `credential`, or `outage`. The turn MUST log the whole cause of a failure at error level.

#### Scenario: A failed credential gives its code

- **WHEN** the endpoint refuses the credential of a turn that runs with no workflow
- **THEN** the outcome is `failed` with the code `credential`, the last frame is `error` with the same code, and the log holds the cause

#### Scenario: A refused request gives its code

- **WHEN** the endpoint refuses a request of a turn with the status `400`
- **THEN** the outcome is `failed` with the code `provider`, the last frame is `error` with the same code, and the log holds the cause

#### Scenario: A turn that ran gives its stop reason

- **WHEN** a turn ends with a reply
- **THEN** the outcome is `done` with the stop reason of the root loop, the usage of the turn, and the final text

### Requirement: A turn runs on the model of its thread

A chat turn MUST read the `model` of its thread before its run. A turn workflow MUST read it in its `chat-turn.prepare` step, thus a replay uses the recorded value. When the thread names a model, the root loop of the turn MUST run on the provider of that model. `withModel` of the turn provider gives that provider. The compaction rules of the turn MUST read the context window of that provider.

When the thread names no model, the turn MUST run on the provider of the host. When the provider of the host has no `withModel` member, the turn MUST run on the provider of the host. The turn MUST then log a warning that names the model of the thread.

A recorded `chat-turn.prepare` result with no `model` key names no model. A turn that started before the step recorded the model replays such a result, and it MUST run on the provider of the host.

#### Scenario: A pinned thread starts on its model

- **GIVEN** a thread whose model is `claude-opus-5`
- **AND** a turn provider on the model `claude-opus-5-5` with a `withModel` member
- **WHEN** a turn runs on the thread
- **THEN** the first request of the turn goes to the provider of `claude-opus-5`

#### Scenario: A thread with no model starts on the model of the host

- **WHEN** a turn runs on a thread whose model is null
- **THEN** the first request goes to the provider of the host

#### Scenario: A replayed prepare result with no model runs on the model of the host

- **GIVEN** a thread whose model is `claude-opus-5`
- **AND** a turn provider on the model `claude-opus-5-5` with a `withModel` member
- **AND** a turn whose recorded `chat-turn.prepare` result has no `model` key
- **WHEN** a recovery continues the turn
- **THEN** the next request of the turn goes to the provider of the host
- **AND** the turn ends as `done`

### Requirement: A turn records a move to another model on its thread

When the root loop of a chat turn moves the run to another model, the turn MUST write that model to its thread with `setModel`. A turn workflow MUST run the write as the step `chat-turn.model`. The write MUST occur at the move, thus a turn that fails or stops later keeps the pin. A failed write MUST NOT stop the turn, and the turn MUST log a warning.

#### Scenario: A fallback pins the thread

- **GIVEN** a thread whose model is null
- **WHEN** a step of the turn reports a fallback to `claude-opus-5`
- **THEN** the thread reads the model `claude-opus-5` after the turn

#### Scenario: The pin survives a failed turn

- **GIVEN** a turn whose run moves to `claude-opus-5` and then fails
- **WHEN** the turn ends
- **THEN** the thread reads the model `claude-opus-5`

### Requirement: The open of a turn records the person of the turn

The open of a turn MUST take the person of the turn from the `identity.user` of its session only. The parameters of the open hold no user id. When the open makes an absent thread, the new thread MUST get that user as its `user_id`. An existing thread MUST keep its `user_id`, and only that user can open a turn on it.

The claim of the thread MUST write the user of the turn to `active_turn_user_id` of the thread, in the same update that writes `active_turn_id`. A claim that replaces a holder MUST replace its user too. The release of the thread MUST clear the two values together. A versioned migration MUST add the column, and a row that the migration finds MUST keep a null value.

A report session thread that a turn spawns MUST get the user of the session of the turn as its `user_id`.

#### Scenario: A new thread names the person of its first turn

- **GIVEN** no thread with the id of the turn
- **WHEN** a host opens a turn on that id with a session whose `identity.user` is `u1`
- **THEN** the new thread has `userId` `u1`

#### Scenario: A turn of a second person keeps the person of the thread

- **GIVEN** a thread that `u1` opened
- **WHEN** a host opens a turn on it with a session of `u2`
- **THEN** the open gives `not_thread_owner`, and the thread keeps `userId` `u1`

#### Scenario: The release clears the user of the turn

- **GIVEN** a turn of `u1` that holds its thread
- **WHEN** the turn ends and releases the thread
- **THEN** the thread holds no active turn id and no active turn user

### Requirement: A turn stores each later user message as a row of the turn

A turn can take a user message after its opening. The turn MUST store that message as a user row, in the round of the request that holds it. The row MUST carry the author and the display projection of the message. It MUST NOT carry the turn-start marker. The stream of the turn MUST carry a `message-start` for it before the frames of that request.

#### Scenario: A mid-turn message is one row of the turn

- **GIVEN** a turn that took a second user message at a step boundary
- **WHEN** the thread is read back
- **THEN** the turn holds two user rows, and only the first one carries the turn-start marker

### Requirement: A turn has an origin

Each turn MUST carry its origin: `user` for a turn that a user message opened, or `notification` for a turn that an item started. The turn record and the turn-start marker MUST hold the origin. The frames of the turn MUST carry it.

#### Scenario: A wake turn reports its origin

- **WHEN** a `call.done` item starts a turn
- **THEN** the turn record and the first frame of the turn carry the origin `notification`

### Requirement: A message before the first token enters the same request

A user message can arrive before the first output part of a model request. Then the turn MUST cancel that request and send it again with the message. The step of the model call MUST record one call. When the message arrives after the first output part, it MUST wait for the step boundary.

#### Scenario: A message before the first token

- **GIVEN** a turn whose model request gave no output part
- **WHEN** a person sends a message
- **THEN** the provider gets a second request that ends with the message, the step records one model call, and the turn gets no abort

#### Scenario: A message after the first token

- **GIVEN** a turn whose model streams a text
- **WHEN** a person sends a message
- **THEN** the text completes, the message enters the next request, and the same turn answers it

### Requirement: The host names the message, and the open gives a disposition

`ChatTurns.open` MUST take the id of the user message from the host, and it MUST use it as the id of the inbox item. A second open with the same id MUST change nothing, and it MUST give the same result as the first one. The result `started` and the result `queued` MUST both carry the turn id and the item id. The host answers its client with the message id, the turn id, and the disposition, and it gives no stream.

#### Scenario: A resend is a no-op

- **GIVEN** an open with the message id `m-1` that gave `started`
- **WHEN** the host opens again with `m-1` and the same text
- **THEN** the result is `started` with the same turn id, and the thread holds one item `m-1`

#### Scenario: A queued open names its item

- **GIVEN** a running turn
- **WHEN** the host opens with the message id `m-2`
- **THEN** the result is `queued` with the running turn id and the item id `m-2`

### Requirement: The turn record names its turn

The record of a turn in `cortex_thread_turns` MUST hold the id of the turn workflow from its open. A record stored before this change has no turn id. A thread reader starts at the turn in flight or at the next turn, thus it never yields such a record.

#### Scenario: The record of a wake turn

- **WHEN** the turn `notify-<itemId>` opens
- **THEN** its turn record holds the turn id and the origin `notification`

### Requirement: The host withdraws a queued message

`ChatTurns.withdraw(threadId, messageId)` MUST withdraw a message of a person that is still new in the inbox of the thread, and it MUST send the signal of the thread. A message that a turn took MUST give `not_new`, and an id that names no message of the thread MUST give `not_found`.

#### Scenario: The person takes back a queued message

- **GIVEN** a running turn, and a message `m-2` that `open` queued
- **WHEN** the host withdraws `m-2`
- **THEN** the result is `withdrawn`, the thread stream yields `item` with the state `withdrawn`, and no turn takes `m-2`

#### Scenario: A taken message stays

- **GIVEN** a message that a turn took at a boundary
- **WHEN** the host withdraws it
- **THEN** the result is `not_new`

### Requirement: The host refuses the start of a turn with a hook

The process that runs a turn MUST call the hook `onTurnStarted` of the host with the analysis, the thread, the turn, and the origin, before the first model request of the turn. A recovery of the turn in another process MUST call it again, and it MUST take the answer of the first call. A throw of the first call MUST fail the turn before its open with the code `turn_start_refused`. The turn MUST write no row, it MUST withdraw the message of a person, and it MUST hold each wake item of the thread.

#### Scenario: A refused turn

- **GIVEN** a hook that throws
- **WHEN** a person opens a turn
- **THEN** the turn ends `failed` with the code `turn_start_refused`, it has no turn record, and its message is withdrawn

#### Scenario: A recovery calls the hook again

- **GIVEN** a turn whose process stops after a tool step
- **WHEN** a recovery runs the turn
- **THEN** the hook ran at least two times for the turn, and the turn ends `done`

### Requirement: The function of the host gives the credential of a thread, also async

`credentialFor` MUST be able to give a promise. The claim of a wake turn, the start of a turn, and the start of a sub-agent child MUST await it, and they MUST put a credential that it gives into the cache of the process. A wake turn MUST ask the host before the cache. A sync function MUST work as before.

#### Scenario: An async credential

- **GIVEN** a function of the host that gives the credential after 10 ms
- **WHEN** a wake item starts a turn
- **THEN** the turn runs, and a function that gives no credential leaves the thread waiting for a person

### Requirement: The host keeps a mandate for each thread

The thread MUST keep the nullable columns of a mandate of the host: the id, the expiry, the organization, and the subject. `setThreadMandate` MUST write them, and `readThreadMandate` MUST give them, or `null` when one of them is absent. The harness MUST NOT act on them.

#### Scenario: A set and a read

- **GIVEN** a thread with no mandate
- **WHEN** the host sets a mandate and reads it
- **THEN** the read gives `null` before the set, and the same mandate after it

### Requirement: A message id names one message on one thread

The turn of an open MUST take its id from the thread id and the message id, thus a resend on the same thread names the same turn. An open with the id of a message of a different thread, or with a different text, MUST give the refusal `message_id_in_use`, and it MUST change nothing.

#### Scenario: The same id on another thread

- **GIVEN** an open with the message id `m-1` on a thread
- **WHEN** the host opens with `m-1` on a different thread, or with a different text
- **THEN** the result is `message_id_in_use`

### Requirement: Only the owner of a thread opens a turn or queues a message

`ChatTurns.open` MUST refuse a session whose `identity.user` is not the `user_id` of the thread, with the result `not_thread_owner`. The refusal MUST come before the open writes an inbox item, a claim, or a row. Thus a turn never takes a message of a person who is not the owner. A thread always has its owner (see the harness-thread-store capability).

#### Scenario: A collaborator sends into a thread of a different person

- **GIVEN** a thread that `u1` owns, with a turn that runs
- **WHEN** a host opens a turn on that thread with a session of `u2`
- **THEN** the result is `not_thread_owner`, the inbox of the thread holds no new item, and the running turn takes nothing

