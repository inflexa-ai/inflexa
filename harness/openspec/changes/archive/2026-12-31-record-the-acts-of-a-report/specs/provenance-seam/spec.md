## MODIFIED Requirements

### Requirement: The session emits one observation event for each act

The harness MUST emit one typed session event for each of these actions, when
the member is bound:

- make a session, of the kind `conversation` or of the kind `report`
- add a block, for each block that the add lands
- change a block
- remove a block
- move a block
- set the title
- preview the page
- record a version
- write a file with a file tool, from a conversation turn
- approve a plan, when the approval starts the run of the plan

Each event carries the analysis id and the data of its action. Each event
except `write-file` carries the thread id. The `write-file` event carries the
thread id when the scope of the session holds one.

A block event names the block id and the kind of the block. On a change, the
event records the kind after the act, because a kind change is permitted. On
a remove, the event records the kind of the removed block. The set-title
event targets the document, and it carries no block id.

One add can land a section with its child blocks. Thus an add MUST emit one
`add-block` event for each block that it lands, in document order: the added
block first, and then each block under it. A reader of the record then
places each block by its own event. A refused add emits nothing.

The `create-session` event MUST come from the site that writes the thread
row. The site emits it after the row lands, and before any act of that
session. The open of a conversation MUST emit it only when the store says that
this open wrote the row. A refused write emits nothing, because no
session exists. The store of the threads MUST NOT emit, because the state
layer knows no seam.

The `create-session` event MUST name the kind of the session, and it MUST
name the parent thread of a child session. Thus the document of the analysis
tells the whole tree of the sessions. A reader walks that tree with no second
read of the seam. A root session has no parent, thus the event carries none.

The `write-file` event MUST come from the mutate seam of the conversation
agent, after the bytes land. It carries the analysis-root-relative path, the
SHA-256 hash of the exact bytes, the size in bytes, and the tool name. It
also carries the `invocationId` of the tool call. The invocation id is the
replay-stable identity of the write, and the consumer keys the deterministic
call activity on it. A refused write and a failed write emit nothing.

The `approve-plan` event MUST come from the approval of a plan, after the
launch starts the run. It carries the analysis id, the thread id, the plan id,
the run id, `atMs`, and `approvedBy`. `atMs` is the epoch time in milliseconds
of the approval, read before the launch. `approvedBy` is the user id of the
approving person (`input.identity.user`). It is the one session event that carries a
time, because the record must place the approval before the start of its run.
An approval whose plan has an active run emits nothing, and a refused approval
emits nothing.

A durable step can stop after its act lands and before its emit. A rerun of
the step then finds the act. Thus a rerun that finds a landed act MUST emit
the events of that act again. This applies to the spawn of a report session,
and to an authoring call of the model that lands the document. A consumer gets
each of these acts at least one time, and it can get an act two times.

A script that changed a report session does not run again. Thus the events of
its acts come one time, directly after each act lands. When the host stops
between an act and its events, no rerun gives them. The provenance log has the
fact of the act in the transaction of the act.

#### Scenario: A rerun of a landed authoring act emits again

- **GIVEN** an `add_block` call of the model whose step landed its block and then stopped
- **WHEN** the step runs again and finds the stored result of the call
- **THEN** the member receives the `add-block` event of the block again
- **AND** the draft holds the block one time

#### Scenario: The creation of a conversation emits

- **WHEN** the turn writes a new conversation thread and the member is bound
- **THEN** the member receives one `create-session` event with the kind
  `conversation`, and with no parent thread id

#### Scenario: A turn on a thread that exists emits nothing

- **WHEN** the turn runs on a conversation thread that the store already
  holds
- **THEN** the member receives no `create-session` event

#### Scenario: Two opens of one new conversation at the same time emit one event

- **WHEN** two turns open the same new conversation thread at the same time
- **THEN** the member receives one `create-session` event

#### Scenario: The creation of a report session emits

- **WHEN** the spawn of a report session succeeds and the member is bound
- **THEN** the member receives one `create-session` event with the kind
  `report`, the new thread id, and the parent thread id

#### Scenario: A block act names its kind

- **WHEN** the agent adds a chart block and the member is bound
- **THEN** the member receives one event with the action, the block id, the
  kind `chart`, the analysis id, and the thread id

#### Scenario: A nested add names each block

- **WHEN** the agent adds a section that carries a text block and a chart
  block, and the member is bound
- **THEN** the member receives three `add-block` events, in this order: the
  section, the text block, and the chart block, each with its own kind

#### Scenario: A refused nested add emits nothing

- **WHEN** the agent adds a section whose child block the validation refuses
- **THEN** the member receives no `add-block` event

#### Scenario: The set-title action emits

- **WHEN** the agent sets the title and the member is bound
- **THEN** the member receives one event that targets the document, with no
  block id

#### Scenario: A conversation file write emits

- **WHEN** a `write_file` call of the conversation agent lands its bytes and
  the member is bound
- **THEN** the member receives one `write-file` event with the analysis id,
  the thread id, the path, the hash, the size, and the tool `write_file`
- **AND** the event carries the invocation id of the call

#### Scenario: An approval that starts a run emits

- **WHEN** a host approves a plan, the launch starts run `r1`, and the member
  is bound
- **THEN** the member receives one `approve-plan` event with the analysis id,
  the thread id, the plan id, the run id `r1`, and `approvedBy`
- **AND** the event carries the time of the approval

### Requirement: A script that reads or writes a file emits one event

The harness MUST emit one `run-script` session event for each script of `run_script` that ran to its end and that read or wrote a file. The event MUST carry the analysis id, the thread id when the scope holds one, the invocation id of the `run_script` call, the saved script, each file that the script read with its hash, each file that it wrote with its hash and size, the tools that it called, and `ok`. The event MUST come from the fold of the call record, thus a replay emits it again with the same values. A script that the agent refused before its start emits none.

#### Scenario: A script that derived a file emits

- **WHEN** a script reads one table and writes one derived file, and the member is bound
- **THEN** the member receives one `run-script` event with the read, the write, and the saved script

#### Scenario: A script of lookups emits nothing

- **WHEN** a script calls `pubmed` only
- **THEN** the member receives no event
