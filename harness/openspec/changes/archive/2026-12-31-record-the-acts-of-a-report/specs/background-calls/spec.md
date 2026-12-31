## MODIFIED Requirements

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
