# provenance-seam Specification

## Purpose

Define the one provenance surface of the harness: the run emit, the session
emit, and the document read, as one optional seam. The embedder owns the
signed provenance document of the analysis, and the report events belong in
that same document. The harness holds no provenance format, thus it emits
typed events, gives the document back as opaque bytes, and keeps no ledger of
its own.

## Requirements

### Requirement: One seam carries the provenance surface

The harness MUST declare one `ProvenanceSeam` type with three optional
members: the run emit, the session emit, and the document read. Each member
is optional alone, and the harness treats an absent member as absence, never
as an error. The code of the harness never branches on which realization is
bound.

The session emit MUST take the session that the act ran under: the session of
the turn, of the step, or of the run for `approve-plan`. The parameter names no
agent, because the open of a chat has none. Thus a host records an act with no
state of its own about the open turns.

The session of an act of a chat turn MUST carry `turnId`, the id of its root turn.
Work that a call started and that ends after the turn MUST keep the id of that
turn, also when a later turn of the thread runs. An act outside a chat turn has none.

The run emit takes an `AgentSession` parameter, because each of its emit sites
holds one. The workflow body passes the `RunSession` of its durable input. The
run canceler passes the session of the cancel.

#### Scenario: A partial binding works

- **WHEN** the composition binds only the session emit
- **THEN** the session acts emit, the run events go nowhere, and the page
  carries no document asset

#### Scenario: Each act has its own session

- **GIVEN** two open chats of one analysis
- **WHEN** the agent of each chat writes a file
- **THEN** the member receives each event with the session of the chat that wrote the file

#### Scenario: A background call ends after its turn

- **GIVEN** a call of a turn that moved to the background, and the turn ended
- **WHEN** the call emits its act
- **THEN** the session of the act carries the id of the turn that made the call

#### Scenario: The run emit receives the session

- **WHEN** the workflow emits a run event through the bound member
- **THEN** the member receives the event and the `RunSession` of the run

#### Scenario: The run emit receives the session of the cancel

- **WHEN** the run canceler emits the end of a run that it canceled
- **THEN** the member receives the event and the session that the caller gave to the cancel

### Requirement: The emits are fire-and-forget

An emit MUST NOT block the action, and a seam failure MUST NOT fail the
action. The harness does not read a result from an emit member. When a member
is not bound, no event is emitted, and each action proceeds unchanged.

#### Scenario: A seam failure does not fail the action

- **WHEN** a bound emit member throws
- **THEN** the action completes, and the failure is logged

#### Scenario: The member is not bound

- **WHEN** the composition binds no emit member
- **THEN** each action proceeds, and no event is emitted

### Requirement: The document read gives opaque bytes

The document read MUST give the current provenance document and its
attestation as opaque bytes, for one analysis, or absence. The harness MUST
NOT parse the bytes. Thus the format belongs to the writer, and a format
change costs the harness nothing.

#### Scenario: The read gives a document

- **WHEN** the preview asks the bound member for the analysis
- **THEN** the member gives the document bytes and the attestation bytes

#### Scenario: The read gives absence

- **WHEN** the bound member has no document for the analysis
- **THEN** the preview proceeds, and the page carries no document asset

### Requirement: The preview exports the document into the page assets

The preview MUST write the document and the attestation as content-addressed
script assets that register one page global. The asset name derives from the
content hash, thus an unchanged document writes the same asset. The sweep
keeps the assets of the run, and a stale document asset is swept. When the
read member is not bound, the preview writes no document asset.

#### Scenario: The document rides the page

- **WHEN** the preview renders with a bound read that gives a document
- **THEN** the assets hold the document and the attestation as script assets,
  and the page loads them

#### Scenario: The document changes between previews

- **WHEN** a second preview runs after the document changes
- **THEN** the new asset lands under a new name, and the sweep removes the
  old asset

#### Scenario: The page opens offline

- **WHEN** the rendered page opens through `file://`
- **THEN** the document loads through the script asset, with no fetch of a
  local file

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

### Requirement: A download emits one event

The harness MUST emit one `download` session event for each `download` call that completed a file. The event MUST carry the analysis id, the thread id when the scope holds one, the run id and the step id when the agent of a step downloaded, and the invocation id of the call. It MUST carry each completed file that an agent can read, with its canonical `/project/...` path, its hash, its size, and its source: the URL, the accession and the URL, the repository with the commit and the path, or the name and the version of the curated dataset with the URL. The hash MUST be `version:` with the version that the host gave for the placed file, the same value that a step and a script give for a read of that file. Thus the lineage of a result reaches the download of its input. A call that completes no file, and a call that only reuses files, MUST emit nothing.

#### Scenario: A copy of two files of a repository

- **WHEN** a call copies the directory `rnaseq` of `acme/pipelines` at `0a1b2c` with two files, and the member is bound
- **THEN** the member receives one `download` event with the two `/project/...` paths, their hashes, and the repository, the commit, and the path of each file

#### Scenario: A refused download

- **WHEN** a call is refused for its size
- **THEN** the member receives no event

#### Scenario: A step reads a downloaded file
- **GIVEN** a download that the host placed as `/project/src1/downloads/a.csv` with the version `v7`
- **WHEN** a step reads the file, and its reads reach provenance
- **THEN** the event of the download and the read of the step name the file by the same path and the same hash `version:v7`

### Requirement: Each act names the model that wrote its call

Each session event of a tool call MUST carry `by`, with the model that wrote that call. A recorded `askedModel` MUST stand beside it when the request named a different model. A dated id of the requested model is the same model. `model` and `askedModel` MUST be ids with no vendor, also when the host configures `vendor/model`. A call of a script MUST have the model that wrote the script. A provider can move a reply to another model in the middle. Then a call before the move and a call after it MUST each name their own model.

The harness MUST read the answering model from the reply. The harness MUST store the requested model and any valid provider slug from the local model binding with the reply. If the host supplies an invalid provider slug to `createConfiguredAiSdkProvider`, the harness MUST warn once at provider construction without logging the raw value and MUST omit `provider` from the reply attribution. A replay MUST read these facts from the reply checkpoint. A reply that names no model MUST give `model: null`. Older replies without a provider MUST remain readable. The harness MUST leave facts missing from a stored reply unknown and MUST NOT substitute facts from the current configuration or another reply.

`create-session` MUST carry `by` only when an agent started the session. `approve-plan` MUST NOT carry it, because a person approves. The record of a command and of a file write that goes to the artifact registry MUST carry `by` too.

#### Scenario: A move in the middle of a reply

- **WHEN** the model `big-5` writes the call `before`, and the provider then moves the reply to `small-4`, which writes the call `after`
- **THEN** `before` has the model `big-5`, and `after` has the model `small-4` with the asked model `big-5`

#### Scenario: The connection changes before replay

- **GIVEN** a checkpoint that records a reply over one provider
- **WHEN** a restart replays the reply with a different provider and model configured
- **THEN** the replay gives each call the provider and model from the checkpoint, including the original requested model if another model answered

#### Scenario: A stored reply with no model

- **GIVEN** a run whose stored reply names no model, and which a restart continues
- **WHEN** the act of the stored reply and the act of the next reply emit
- **THEN** the first one has `model: null`, and the second one names its model

#### Scenario: An older checkpoint has only the answering model

- **GIVEN** a checkpoint that records the answering model without the requested model or provider
- **WHEN** a restart replays the reply with a provider and a different model configured
- **THEN** the call names the recorded answering model and omits the requested model and provider

### Requirement: The end of a step names each model that answered

`step_completed` MUST carry `models`: each model that wrote a part of a reply in the step, in order and one time each, also for a step that failed or that a person canceled. A step that ended before its first reply MUST have an empty list. A reply with no recorded model MUST give one entry with `model: null`.

#### Scenario: A step that fails after a reply

- **WHEN** a model answers in a step, and the next request fails the step
- **THEN** its `step_completed` event has the status `failed` and names that model

#### Scenario: A step that waited over the upgrade

- **GIVEN** a step that started before the harness recorded the models
- **WHEN** it continues and completes
- **THEN** its event has first an entry with `model: null`, and then the models of its next replies
