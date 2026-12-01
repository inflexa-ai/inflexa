# agent-instances Specification

## Purpose
An agent instance is a persistent sub-agent of a thread, for example the planner of a conversation. It is a child thread with its own inbox, turns, history, and stream. It talks only to its parent thread, through fixed kinds of items.

## Requirements

### Requirement: An agent instance is a child thread

An agent instance MUST be a row of `cortex_analysis_threads` with the `thread_type` of its kind (`planner` or `analogy`), the parent thread in `parent_thread_id`, and a `key`. The key is the number of the instance among the instances of its kind in the thread: `start_agent` MUST give each new instance the next number of its kind. The same start MUST give the same instance, thus a replay starts none. An instance MUST live as long as its thread.

#### Scenario: The first start makes planner-1

- **GIVEN** a conversation thread with no planner
- **WHEN** the chat agent calls `start_agent` with the role planner
- **THEN** the analysis holds one thread of the type `planner`, with the conversation thread as its parent and the key `1`

#### Scenario: A second start makes a second planner

- **GIVEN** a conversation thread with the instance planner-1
- **WHEN** the chat agent calls `start_agent` with the role planner again
- **THEN** the analysis holds a second planner thread with the key `2`
- **AND** planner-1 still takes a message

### Requirement: A handle names an instance of the thread

The handle of an instance is its kind and its number, for example `planner-2`. A handle MUST resolve only among the instances of the thread that sends. A message to a handle that no instance of the thread has MUST be refused, and the refusal MUST name the handles of the thread.

#### Scenario: Two conversations have two planners

- **GIVEN** two conversation threads of one analysis, each with a planner
- **WHEN** each thread resolves the handle `planner-1`
- **THEN** each thread gets its own planner thread

#### Scenario: An unknown handle

- **GIVEN** a conversation thread with the instance planner-1
- **WHEN** the chat agent calls `send_to_agent` to `planner-9`
- **THEN** the call is refused, and the refusal names planner-1

### Requirement: A message to an instance runs its turn as a background call

`start_agent` and `send_to_agent` MUST put an `agent.message` item with no wake flag into the inbox of the instance, with the sender and the text. They MUST then run one turn of the instance as a child workflow. The call MUST move to the background at once, and the model reads the placeholder of the call.

#### Scenario: The call moves to the background at once

- **WHEN** a turn calls `start_agent` with the role planner
- **THEN** the call gets the placeholder of a background call, and the planner continues in its child workflow

### Requirement: A message to a working instance waits for its next step

A message to an instance whose turn runs and does not ask MUST wait in the inbox of the instance, and the call MUST return at once with no background call. The running turn MUST take the message at its next step boundary.

#### Scenario: A message during a turn of the instance

- **GIVEN** a planner whose turn runs and does not ask
- **WHEN** the chat agent calls `send_to_agent` to that planner
- **THEN** the call returns at once, the message waits in the inbox of the planner, and no second turn starts
- **AND** the next request of the running turn holds the message

### Requirement: A message that arrives before the end of a turn continues the turn

When a turn of an instance ends and its inbox holds a new message, the turn MUST keep the thread and continue with the message in a next round, with no new turn. A planner MUST store the plan of each round under its own id, with the plan of the round before as its parent. The report of the turn is the result of its last round, and it counts one generation. The turn MUST end after a fixed count of rounds, and the next turn of the instance then takes the messages that wait.

#### Scenario: A change that arrives while the planner submits

- **GIVEN** a planner whose request gives an accepted plan
- **WHEN** the chat agent sends "Also add a QC step." before the turn ends
- **THEN** the turn runs one more round that holds the message, and the report gives the revised plan
- **AND** the revised plan names the first plan as its parent, and the thread of the planner holds one turn

### Requirement: An instance keeps its history across turns

The turn of an instance MUST read the history of the instance thread, take the new `agent.message` items as its new messages, and store its messages in the instance thread with a turn record. Thus a later turn continues with the context of the earlier turns.

#### Scenario: A revision continues the same instance

- **GIVEN** a planner instance whose first turn reported a plan
- **WHEN** the chat agent calls `send_to_agent` to that planner with a message that asks for a change
- **THEN** the second turn of the planner sends its model the messages of the first turn and then the new message
- **AND** the planner thread holds the two turns

### Requirement: The terminal tool of an instance is its report

The result of the terminal tool of an instance (`submit` with an accepted plan, `report`, `record_analogy`) MUST be the report of the turn. The end of the turn MUST put the `call.done` item of the parent call. Its result MUST start with the header of the report: the handle of the instance, the kind `report`, the generation, and the statement that it comes from an agent. Then the result of the terminal tool follows. The generation is the count of the reports of the instance.

#### Scenario: A plan and a revision have two generations

- **GIVEN** a planner that reported a plan in its first turn
- **WHEN** a second turn reports a revised plan
- **THEN** the `call.done` item of the first call carries the generation 1, and the item of the second call carries the generation 2

### Requirement: An ask blocks the instance until its parent answers

The instance tool `ask({ question })` MUST put one `agent.ask` item with the wake flag into the inbox of the parent thread, with the handle, the generation, and the question. The call MUST then wait until an `agent.answer` item arrives in the inbox of the instance, and it MUST give the answer as its result.

#### Scenario: An ask wakes the parent

- **GIVEN** a free conversation thread whose planner runs
- **WHEN** the planner calls `ask` with "Which organism?"
- **THEN** the inbox of the conversation holds one `agent.ask` item with the question, and a wake turn starts

### Requirement: An ask waits with a cap, and only while its turn runs

The wait of an ask MUST end at its cap of 24 hours, and the call then gives no answer, thus the agent continues. The wait MUST end at once when the turn of the instance no longer runs, for example after a cancel. The time of the wait MUST NOT count toward the wall-clock guard of the agent. Each end of a turn MUST clear the ask of the instance, and a send MUST ignore the ask of a turn that no longer runs.

#### Scenario: An ask that nobody answers

- **GIVEN** a planner that asks, and a parent that does not answer
- **WHEN** the cap of the ask passes
- **THEN** the call of `ask` gives no answer, the planner continues, and the ask of the instance is clear

#### Scenario: A message after a turn that ended in an ask

- **GIVEN** a planner whose turn ended while it asked
- **WHEN** the chat agent calls `send_to_agent` to that planner
- **THEN** the message starts a new turn of the planner, and it is no answer

### Requirement: A message to an instance that asks is the answer

A message of the parent to an instance that asks, with `send_to_agent`, MUST become the `agent.answer` item, with no wake flag. That call MUST return an acknowledgment, and it MUST start no background call.

#### Scenario: The answering call is no background call

- **GIVEN** a planner that waits in `ask`
- **WHEN** the chat agent calls `send_to_agent` to that planner
- **THEN** the call returns an acknowledgment at once, and the thread has no new background call

#### Scenario: An answer ends the ask

- **GIVEN** a planner that called `ask` with "Which organism?"
- **WHEN** the chat agent calls `send_to_agent` to that planner with the message "Mouse"
- **THEN** the call of `ask` gives "Mouse", and the planner continues in the same turn
- **AND** the `send_to_agent` call returns an acknowledgment, and it starts no turn and no background call

### Requirement: An ask takes one answer

An ask MUST take one answer only. A second message of the parent while the same ask waits MUST wait in the inbox, and the turn MUST take it at its next step boundary.

#### Scenario: A second message during an ask waits for the next step

- **GIVEN** an ask that got its answer
- **WHEN** the parent sends a second message before the turn takes the answer
- **THEN** the inbox of the instance holds the answer and one `agent.message` item, and the ask gives only the answer

### Requirement: Progress is coalesced and wakes nothing

The instance tool `progress({ text })` MUST put one `agent.progress` item into the inbox of the parent thread, with no wake. Its coalesce key MUST be `agent:<instance>:progress`, thus the items that no turn took yet merge into one item.

#### Scenario: Two progress notes merge

- **WHEN** a planner calls `progress` two times before a turn of the parent takes the inbox
- **THEN** the inbox of the parent holds one `agent.progress` item with the count 2 and the latest text, and no turn started

### Requirement: An item from an agent carries a header

Each item that an instance puts into its parent MUST render with a header: the handle of the sender, the kind, the generation, and the statement that the item comes from an agent, not from the user, and approves nothing.

#### Scenario: The header of an ask

- **WHEN** an `agent.ask` item enters a request of the parent
- **THEN** its text starts with the envelope and the header, and then the question

### Requirement: The roster of a thread enters the conversation when it changes

A turn of a thread with instances MUST give the roster of the thread as a context record of the kind `agent-roster` (see the chat-turn capability): each instance with its handle and its state (`idle`, `working`, or `asking`). The turn MUST store the record only when its text differs from the latest roster record in the window. A thread with no instance gets no roster record.

#### Scenario: A new instance changes the roster

- **GIVEN** a conversation with no roster record
- **WHEN** the planner instance exists, and the next turn of the conversation starts
- **THEN** the turn stores a roster record that names `planner-1`

### Requirement: The topology is a strict tree

An instance MUST send only to its parent thread. A parent MUST send only to its own instances. Each send MUST be logged with the handle, the resolved thread, the generation, and the decision. A refused send MUST make one row in `cortex_agent_dead_letters` with the sender, the handle, the kind, the reason, and the payload.

#### Scenario: A refused send is a dead letter

- **WHEN** the parent sends to a handle that no instance of the thread has
- **THEN** `cortex_agent_dead_letters` holds one row with the reason `unknown_handle`
