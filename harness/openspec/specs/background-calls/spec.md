# background-calls Specification

## Purpose
A background call is a tool call that continues after its turn stopped waiting for it. The turn gets a placeholder, the work goes on, and its end comes back as an item of the inbox.

## Requirements

### Requirement: A user message promotes the running calls

A `user.message` item can arrive while tool calls of a turn run. Then the turn MUST promote each running call that is not `inline`. The promote MUST stay active until the next step boundary. Thus a call that waits for the call lock and starts after the promote also moves to the background.

#### Scenario: A message during a slow call

- **GIVEN** a turn with one running call of a promotable tool
- **WHEN** a person sends a message
- **THEN** the call gets a placeholder result, the message enters the next request, and the work of the call continues

#### Scenario: A call that starts after the promote

- **GIVEN** a reply with two calls of a tool that is not concurrent, and the first call runs
- **WHEN** a person sends a message, and then the second call starts
- **THEN** both calls get a placeholder result in the same step

#### Scenario: An inline tool is not promoted

- **GIVEN** a turn with a running call of an `inline` tool
- **WHEN** a person sends a message
- **THEN** the call runs to its end, and the message enters the request after the result

### Requirement: The model starts a call in the background

A call of a backgroundable tool with `background: true` MUST move to the background at its start, with no user message. It MUST get the same placeholder, row, and end item as a promoted call. An approval of the call MUST come before the start. A call that cannot move, because it runs outside a step, MUST run to its end in its turn.

#### Scenario: A long script in the background

- **GIVEN** a chat turn
- **WHEN** the model calls `run_script` with `background: true`
- **THEN** the call gets its placeholder at once, the turn continues, and the end of the script comes as a `call.done` item that wakes the thread

### Requirement: A promoted call gets a permanent placeholder result

The result of a promoted call MUST be a placeholder that the turn never changes. The placeholder MUST give the id of the background call. It MUST state that a notification comes when the call ends. It MUST tell the model not to poll and not to guess the result. The outcome of the call MUST be `backgrounded`, with the id of the background call.

#### Scenario: The placeholder survives a replay

- **GIVEN** a promoted call whose work ended while the turn was down
- **WHEN** the turn recovers and replays the step
- **THEN** the step gives the same placeholder, and the work of the call ran one time

#### Scenario: The outcome names the call

- **WHEN** a call is promoted
- **THEN** its tool-call frame carries the outcome `backgrounded` and the id of the background call

### Requirement: The work of a promoted call runs outside its step

After the promote, the work of an in-memory call MUST run outside the context of its step and of its turn. A write of the work to the stream of the turn after the promote MUST fail. Emits of the call before the promote MUST reach the stream of the turn before the placeholder returns.

#### Scenario: No ghost frame

- **GIVEN** a promoted call that emits a part after the promote
- **WHEN** the turn continues
- **THEN** the stream of the turn holds no frame of that part, and no frame lands in a step that is already recorded

#### Scenario: A part before the promote is kept

- **GIVEN** a call that emits a part, and then a message promotes it
- **WHEN** the placeholder returns
- **THEN** the stream of the turn holds the part one time, inside the frames of the call

### Requirement: A background call has a row with a lease

Before the placeholder returns, the harness MUST write a row for the call. The row holds the executor id, the incarnation of the process, a lease, the thread, the tool, and the state `running`. The work MUST renew the lease while it runs. The end of the call MUST write the terminal state and the notification item in one transaction.

#### Scenario: The row lands before the placeholder

- **WHEN** a call is promoted
- **THEN** the row of the call exists with the state `running` before the model gets the placeholder

#### Scenario: The end is atomic

- **GIVEN** a process that crashes after the end of a call wrote its state
- **WHEN** the rows are read
- **THEN** either the state and the item both exist, or neither exists

### Requirement: A sweep marks the calls of a dead process as interrupted

At its start, a process MUST mark each `running` in-memory call of its executor with an earlier incarnation as `interrupted`. Any process MUST mark a `running` call whose lease expired as `interrupted`. Each mark MUST write one `call.interrupted` item without the wake flag. The sweep MUST find its rows through an index of the live calls, and its work MUST NOT grow with the calls that ended. A late end of a dead call MUST write nothing.

A call that ended with no result can have made a part of its changes, and a new call of the tool does not find them. Thus the text of each `call.interrupted` and `call.canceled` item MUST say this, and MUST tell the agent to look at what the call did before it calls the tool again.

#### Scenario: A restart interrupts the calls of the process

- **GIVEN** a promoted call of incarnation 1, and a process that starts again as incarnation 2
- **WHEN** the sweep runs
- **THEN** the call is `interrupted`, one item exists, and no turn starts for it

#### Scenario: The agent reads that a lost call can have made changes

- **WHEN** the agent reads the item of a call that a restart, a time limit, or a person ended
- **THEN** the item says that the call can have made a part of its changes, and that the agent must look at them before it calls the tool again

#### Scenario: A dead promise writes nothing

- **GIVEN** a call that the sweep marked `interrupted`
- **WHEN** the promise of the old incarnation ends
- **THEN** the row and the inbox do not change

#### Scenario: The sweep ignores the history

- **GIVEN** a history of calls that ended, and a few live calls
- **WHEN** the sweep runs
- **THEN** the plan reads the live rows through an index, and the terminal rows are not read

### Requirement: The end of a call is an item of the inbox

When a background call ends, the harness MUST put one item into the inbox of its thread: `call.done` with a summary of the result and a reference to the full output, or `call.failed` with the error. The item MUST carry the usage of the call. `call.done` and `call.failed` MUST wake the thread. The id of the item MUST derive from the id of the call.

#### Scenario: A done item wakes the thread

- **GIVEN** a promoted call whose turn ended
- **WHEN** the call ends with a result
- **THEN** the inbox holds one `call.done` item, and a turn starts that reads the summary

#### Scenario: A large output stays out of the context

- **WHEN** a call ends with an output larger than the cap of a tool result
- **THEN** the item holds a reference to the output, and the model text holds the summary and the reference

### Requirement: A host stops one background call

A host MUST be able to stop a background call by its id. The stop MUST abort the work, mark the row `canceled`, and put one `call.canceled` item without the wake flag. The stop of the turn that promoted the call MUST NOT stop the call. A call that passes its deadline MUST end as `canceled` with an item that wakes the thread.

#### Scenario: A turn stop keeps the call

- **GIVEN** a promoted call
- **WHEN** the host stops the turn
- **THEN** the turn closes as `aborted`, and the call continues

#### Scenario: A call stop ends the call

- **GIVEN** a promoted call
- **WHEN** the host stops the call
- **THEN** the work gets an abort, the row is `canceled`, and the inbox holds one `call.canceled` item

#### Scenario: A deadline ends the call

- **GIVEN** a promoted call with a deadline
- **WHEN** the deadline passes
- **THEN** the row is `canceled` with the reason `deadline`, and the item wakes the thread

### Requirement: The parts of a call after the promote go to the channel of the call

A data part that a promoted call emits after the promote MUST go to a channel of the call. A host MUST be able to read the channel of a call live. A part that the display keeps MUST persist with the call. The display read of the thread MUST place it after the tool card of its call, and the card MUST carry the id of the call.

#### Scenario: A reader follows a promoted call

- **GIVEN** a promoted call that emits progress parts
- **WHEN** a host reads the channel of the call
- **THEN** the host gets each part in order, and the read ends when the call ends

#### Scenario: A kept part survives a reload

- **GIVEN** a promoted call that emitted a kept part after its turn ended
- **WHEN** the display of the thread is read
- **THEN** the part comes after the tool card of its call, and the card carries the id of the call

### Requirement: A promoted sub-agent continues as its child workflow

When a user message promotes a call of a tool that runs a sub-agent, the child workflow MUST continue. The end of the child MUST put a `call.done` or `call.failed` item that carries its usage. A stop of the turn MUST cancel the children that are not promoted, and it MUST keep each promoted child.

#### Scenario: The planner continues after the turn

- **GIVEN** a turn whose `start_agent` call of a planner runs
- **WHEN** a person sends a message, and the turn ends after its answer
- **THEN** the planner continues, and its end puts one item with the plan and the usage of the planner

#### Scenario: A turn stop spares the promoted planner

- **GIVEN** a turn with a promoted planner and a running analogy sub-agent that is not promoted
- **WHEN** the host stops the turn
- **THEN** the analogy child is `CANCELLED`, and the planner child continues
