# prov-harness-bridge Specification

## Purpose
How the CLI connects the provenance of the harness to its own provenance bus. One bridge maps each run event and each session event of the harness onto a bus event. An artifact registry adapter changes the registration of a step into command and file events, and the bridge reads the stored document with an attestation.

## Requirements

### Requirement: The artifact-registry bus adapter translates registration into provenance events

The cli SHALL provide an `ArtifactRegistry` realization (the bus adapter, in
`src/modules/harness/`) constructed with the provider slug of the model
connection, whose `register(input, session)` translates one step's
registration into bus events and nothing else. The adapter emits COMMAND, FILE, and
USED-INPUT events — step lifecycle events come from the harness's scheduler
settlement:

- **Producer grouping**: partition the reconciled manifest entries by their
  collector record's `producer` object reference (the reference implementation's
  grouping — one group per command/file-tool execution surviving last-write-wins);
  entries with NO record form the LEAF bucket. The partition is exclusive: a file is
  in exactly one group or the leaf bucket, never both.
- Per COMMAND group, emit ONE `prov.command_executed` (the `command` variant with
  command / args / exitCode / durationMs / scriptPath and the group's outputs as
  analysis-scoped `(path, hash)` keys),
  with the model that wrote its call (`producer.by`). Then emit
  that group's `prov.file_written` events, with `generation:
  "command"`, the same model, and the step ref. Per FILE-TOOL group, emit
  `prov.file_written` with `generation: "call"`,
  `call: { invocationId, tool }` from the collector record's producer, with the
  facts of the render when the producer carries them, the model that
  wrote the call, and the step ref — and NO command event: the recorder mints the
  deterministic call activity from the event. Leaf-bucket entries emit
  `prov.file_written` with `generation: "step"`, a null model, and the step ref: no
  call is known, and the step names its models.
  The producer's observation timestamp SHALL NOT be forwarded.
- **Superseded versions**: before the groups, emit one `prov.file_written` with
  `generation: "call"` for each superseded version of a step file that a file tool
  wrote, in the order of the writes. The file is the `(path, hash)` of that version,
  and the call is the call of the tool that wrote it. A version whose `(path, hash)`
  is the final manifest entry, or a version already emitted, SHALL emit nothing.
- **Command-scoped inputs**: the group's `inputs` are its record's per-command reads
  with `source ∈ "input" | "artifact"` passed through (container paths
  stripped to analysis-relative), `source: "project"` reads passed through with
  their canonical path `/project/{sourceId}/{path in source}`, and `source: "own"` reads — the step's own
  prior outputs — RESOLVED to their analysis-scoped `runs/{runId}/{stepId}/…` form
  and included ONLY when that path is present in the reconciled manifest (a read of
  a written-then-deleted phantom is dropped: its entity was never registered and the
  edge would dangle). A read whose hash is the hash of an emitted superseded version
  SHALL point at that version. Each other such read points at the final entity of
  the path. This is what makes intra-step chains representable at command
  scope while the step-level registry continues to skip `"own"` reads.
- Manifest entries arrive STEP-relative; the adapter SHALL scope paths to the
  analysis-scoped form for events, QName seeds, and the `registered[].path`
  write-back key, as before.
- Emit `prov.input_used` once per tracked input ref (skip `source: "own"`),
  and report hash-less entries or refs in `failed` — both unchanged from the prior
  revision.
- The result SHALL report each emitted entry in `registered` with the file's
  deterministic PROV QName as `externalId`; `sync()` SHALL be a local no-op; the
  adapter SHALL NOT write to a harness-owned table and SHALL
  NOT emit `prov.step_completed`.

#### Scenario: Registration emits command groups before their files

- **WHEN** `register` is called with three manifest entries where two share one command's producer record and one was written by a file tool
- **THEN** the bus receives one `prov.command_executed` (with two outputs), then its two `prov.file_written` events, then one call-generation `prov.file_written` for the file-tool write
- **AND** the result reports three `registered` entries

#### Scenario: A file-tool write carries its call ref and no command event

- **WHEN** a manifest entry's collector record holds a `file_tool` producer with an invocation id
- **THEN** its `prov.file_written` carries `generation: "call"`, `call: { invocationId, tool }`, the step ref, and the model id, and no `prov.command_executed` references it

#### Scenario: A rendered script that the agent edited after a run

- **GIVEN** a registration whose collector holds a superseded version of `work/tpl-x.R` that `run_template` wrote, a command that read that version, and a final version that `edit_file` wrote
- **WHEN** `register` is called
- **THEN** the bus receives a call-generation `prov.file_written` for the rendered version with its own hash, its `run_template` call, and the facts of the render
- **AND** the `prov.command_executed` of the command lists the rendered version as its input, and not the final version

#### Scenario: Two calls of one step with two models

- **WHEN** one model writes a command of a step, and another model writes a file with a file tool
- **THEN** the command event and its file name the first model, and the file event of the file tool names the second one

#### Scenario: A leaf entry emits no command event

- **WHEN** a manifest entry has no collector record for its path
- **THEN** no `prov.command_executed` references it and its `prov.file_written` carries `producer: "command"` (the existing inotify-only fallback) — its generation edge falls to the step activity in the document

#### Scenario: An intra-step read becomes a command-scoped input

- **WHEN** a command's record contains an `"own"`-source read of a path that another group in the same registration produced
- **THEN** that command's `prov.command_executed` lists the read among `inputs` in its analysis-scoped form with `source: "own"`, while the step-level `prov.input_used` events still skip it

#### Scenario: A phantom self-read is dropped, not dangled

- **WHEN** a command's record contains an `"own"`-source read of a path absent from the reconciled manifest (written then deleted)
- **THEN** the read appears in no event — no `used` edge references an unregistered entity

### Requirement: The harness exposes an optional run-lifecycle provenance callback

The harness MUST carry the run emit as the `emitRunEvent` member of its `ProvenanceSeam`, with the signature `(event: RunProvenanceEvent, session: AgentSession) => void`. An implementation can ignore the session parameter, thus a realization that reads only the event stays correct. `RunProvenanceEvent` MUST be a harness-owned plain union, with no tsprov import and no bus import in the harness API. The harness has no dependency on tsprov, and a harness lint rule MUST ban every tsprov import. The other seam shapes, `SessionProvenanceEvent` and `ProvenanceExport`, obey the same plain-shape rule. The workflow body reads its timestamps with `DBOS.now()`, a checkpointed step, thus a re-executed body emits identical values. The run canceler is the second emit site. It reads the wall clock one time for the events of one cancel, because no replay fires them again:

- `{ type: "run_started"; analysisId; runId; planSummary; stepCount; atMs }`, emitted at the run-started boundary, beside the `data-run-started` stream part.
- `{ type: "step_completed"; analysisId; runId; stepId; status; durationMs?; atMs }`, emitted at EVERY scheduler-loop settlement branch — the only site that observes every executed step. `status` maps the settlement outcome: `complete` → `"completed"`, `canceled` → `"canceled"`, and `failed`, `blocked`, or a child error → `"failed"`. `durationMs` is the durable result duration of the child where present. A step that was never dispatched, as the dependent of a failed sibling, emits nothing. It never executed, and the terminal status of the run carries that outcome. The run canceler also emits it, with `"canceled"`, for each step that its cancel cut, when its terminal write wins.
- `{ type: "run_completed"; analysisId; runId; status; atMs; durationMs }`, emitted at BOTH terminal boundaries of the body, beside `data-run-completed` AND `data-run-failed`. `status` is the terminal status of the body, `RunStatus` minus `running`, and `durationMs = atMs − the run_started atMs`. The run canceler also emits it, with `"canceled"`, when its terminal write wins. Its `durationMs` is `atMs` minus the start time of the run row, not less than 0.

A call site in the workflow body MUST invoke the member directly, never inside a DBOS step. Body re-execution on recovery must fire the emission again. Each call site MUST guard it, thus a throwing observer never fails the run or the cancel. When the member is absent, the workflow behaves exactly as before.

#### Scenario: A zero-artifact step is still recorded

- **WHEN** a step completes without producing any registrable artifact (empty reconciled manifest)
- **THEN** the run emit still receives `step_completed` with `status: "completed"` from the settlement site — the step appears in the signed document although registration never ran

#### Scenario: Failed and canceled steps are recorded with their status

- **WHEN** one step fails and the fail-fast cascade cancels an in-flight sibling
- **THEN** the run emit receives `step_completed` with `status: "failed"` for the first and `status: "canceled"` for the sibling. A dependent step that was never dispatched produces no event

#### Scenario: Replay re-emits identical timestamps

- **WHEN** DBOS recovery re-executes the workflow body after a host kill
- **THEN** every re-fired event carries the same `atMs` and `durationMs` values as the original emission, thus the recorded activities merge without value conflicts

#### Scenario: Absent member changes nothing

- **WHEN** the composition binds no run emit member
- **THEN** the workflow runs identically to the pre-change behavior

#### Scenario: A won cancel emits the end of the run

- **WHEN** the run canceler cancels a running run with one cut step, and its terminal write wins
- **THEN** the run emit receives `step_completed` with `status: "canceled"` for the cut step, then `run_completed` with `status: "canceled"`, each with the session of the cancel

### Requirement: The cli realizes the callback as bus emission with the system actor

The cli composition MUST realize the run emit member by mapping all three harness
arms to bus events: `run_started` → `prov.run_started` (run ref with `planSummary` and
`startedAtMs`), `step_completed` → `prov.step_completed` (a `ProvStepOutcome` with
the settlement status, `completedAtMs`, and duration, with each model that answered in
the step, in order), and
`run_completed` → `prov.run_completed` (outcome with status, `completedAtMs`, and
duration) — each
stamped with the existing system actor (cli version + commit). The realization SHALL
be constructed with one CONFIGURED fact: the model connection's `provider` slug (see
`model-connection` — setup-recorded in `cliproxy` mode, user-stated in `direct` mode),
never a credential, and never a provider derived from the model id. The harness gives
the model id of each reply, and the realization SHALL put the slug before it. No reply
records its provider, and a change of the connection starts a new process. Thus the
realization SHALL give a null model for the replies of work that a recovery resumes, and
it MUST NOT guess the provider. The boot SHALL read the ids of the live workflows before
DBOS launches: a run or a chat turn with such an id is resumed work. Only a run or a chat
turn that started in this process names its models, thus the late cancel of an earlier run
names none. Background work belongs to the turn that started it. After a failed read, the process SHALL name no
model. Resumed work emits its earlier acts again: when the document holds an act, a repeat with
no model SHALL add its files and its reads, and it MUST NOT change what the document says
of the model or of the build that did the act. A pause, an approval, and a change of the model of an
agent start no new process, thus they change nothing. The
realization MUST NOT read the configured model. The mapping SHALL use
the harness-supplied `analysisId` unchanged and SHALL pass timestamps through without
re-reading any clock.

#### Scenario: Every executed step lands in the signed document

- **WHEN** `inflexa run` executes a plan where one step succeeds with artifacts, one succeeds with none, and one fails
- **THEN** the signed provenance document contains three step activities carrying statuses `completed`, `completed`, and `failed` — with true settlement times and durations, each associated with the model agent of each model that answered in the step

#### Scenario: A run whose host process ended is still recorded on recovery

- **WHEN** the cli process ends mid-run (detach, crash, or kill) and a later boot's DBOS recovery re-executes the workflow to a terminal status
- **THEN** the re-executed body re-fires `emitProvenance`, the recorder records the completion, and the unified document contains a single run activity whose times equal the original workflow-observed times

#### Scenario: Another model answered in a step

- **WHEN** a step asks for `claude-test` over a connection with the provider `anthropic`, and `claude-small` gives one of its replies
- **THEN** the step event names `anthropic/claude-test` and `anthropic/claude-small` in `model`, and `anthropic/claude-test` in `askedModel`

#### Scenario: Nobody recorded the model of a reply

- **WHEN** the harness gives a null model for a reply, for example a reply that an earlier release stored
- **THEN** the event carries a null model, the signed document says `inflexa:modelRecorded = false`, and no configured model takes its place

#### Scenario: The connection changes between two steps

- **GIVEN** a run whose first step ended over `anthropic`
- **WHEN** the connection changes to `openai`, and the recovery of the run ends the second step
- **THEN** the first step names its `anthropic` model only, and the second step names no model and says `inflexa:modelRecorded = false`

#### Scenario: The connection changes during a chat turn

- **GIVEN** a chat turn that wrote a file over `anthropic`
- **WHEN** the connection changes to `openai`, and the recovery of the turn writes a second file
- **THEN** the first write keeps its `anthropic` model, the second write names no model, also when background work of the turn makes it after the next turn started, and the next turn of the thread names its `openai` model

#### Scenario: A run waits for a person

- **WHEN** a run waits for an approval or for a resume, and its process does not end
- **THEN** the steps after the wait name their model

#### Scenario: A direct connection is recorded with its stated provider

- **WHEN** the connection is `{ mode: "direct", provider: "deepseek", … }` and `some-alias-v2` answers
- **THEN** the step events carry `deepseek/some-alias-v2` — no `unknown/` fallback exists

### Requirement: The cli realizes the document read

The cli MUST realize the read member of the seam. The realization drains the provenance flush, reads the stored document bytes, and builds a fresh attestation over them. The stored bytes are the exact signed bytes, thus the attestation matches the document. An analysis with no stored document gives absence, in-band, and the realization MUST NOT treat absence as an error. When the attestation build fails, the realization MUST give absence, and it MUST log the failure. A document without its proof never reaches a page.

#### Scenario: A populated analysis gives both strings

- **WHEN** the preview asks the read for an analysis with a stored document
- **THEN** the read gives the stored document bytes and a matching attestation string

#### Scenario: No document gives absence

- **WHEN** the preview asks the read for an analysis whose provenance column is null
- **THEN** the read gives absence, and the page renders with no provenance assets

#### Scenario: A failed attestation gives absence

- **WHEN** the key file does not load and the attestation build fails
- **THEN** the read gives absence, the failure is logged, and the page renders with no provenance assets

#### Scenario: The drain closes the debounce race

- **WHEN** a report act lands and the preview reads the seam before the debounced flush fires
- **THEN** the drain runs first, and the read gives the bytes that include the act

### Requirement: The cancel route records the end of the run that it cancels

The cli MUST build the run canceler of its cancel route with the `ProvenanceSeam` that the boot installed. The canceler then emits the end of a run that it cancels through the run emit of that value. The realization maps the events as for the body. Thus an aborted run gets `prov.step_completed` with the status `canceled` for each cut step, and `prov.run_completed` with the status `canceled`.

The recorder signs these events into the document of the analysis. The agent switch and the activity time read the same `prov.run_completed`. When no boot installed one, the canceler gets none, and the cancel converges with no provenance.

#### Scenario: The production canceler carries the installed provenance binding

- **GIVEN** a boot that installed a `ProvenanceSeam`
- **WHEN** the cancel route makes the deps of its production canceler
- **THEN** the deps carry that exact value
- **AND** with none installed, the deps carry none

#### Scenario: An aborted run ends in the signed document

- **GIVEN** a running run with one cut step, and an installed `ProvenanceSeam`
- **WHEN** the cancel route cancels the run, and the terminal write of the canceler wins
- **THEN** the document of the analysis holds the run activity with an end time and the status `canceled`
- **AND** it holds the activity of the cut step with the status `canceled`, associated with the model agent

#### Scenario: An aborted run leaves the agent-switch gauge

- **GIVEN** a model selection that waits for idle, and the aborted run as the only work in progress
- **WHEN** the cancel route cancels the run, and the terminal write of the canceler wins
- **THEN** the gauge leaves the run, and the waiting selection applies

### Requirement: The cli realizes the provenance seam as one bridge, with the source of each download

The cli MUST realize the whole `ProvenanceSeam` in `src/modules/harness/prov_bridge.ts`. The seam constructor MUST take the provider slug of the connection, and no model. The boot MUST build one seam and install it. The core bag, the run-engine deps, and the chat turn read that one installed object. The session emit maps each seam event onto its bus member. It stamps the system actor, and it carries the model that the harness names in `by`: the model that wrote the tool call of the act, and the asked model when another one answered. A session that no agent started carries no model. The `write-file` seam event maps onto the flattened `prov.file_written`: `generation: "call"`, the call ref with the invocation id, the tool, and the optional thread id, and NO step ref. The conversation creation emits inside the turn, through the same installed object. The `download` seam event maps onto `prov.files_downloaded` with the path, the hash, the size, and the source of each file, and the kernel records it as the event `files_downloaded`. An input ref with a `download` maps onto the `download` of `prov.input_used`.

The `approve-plan` event of `ProvenanceSeam` is the one exception to the system actor. It maps onto `prov.plan_approved` with the person actor of the user and no model. A person approves the plan, and no model drives the act. Its approval ref carries the thread id, the plan id, the run id, and the time of the event as `approvedAtMs`.

#### Scenario: A created report session reaches the bus

- **WHEN** the harness emits `create-session` with kind `report` and a parent thread
- **THEN** the bridge publishes `prov.session_created` with the thread id, the kind, the parent thread id, and the actor

#### Scenario: A block act carries its kind

- **WHEN** the harness emits `add-block` with the kind `figure`
- **THEN** the bridge publishes `prov.report_block_added` whose block carries the kind `figure`

#### Scenario: A conversation write maps onto the flattened file event

- **WHEN** the harness emits `write-file` with a thread id and an invocation id
- **THEN** the bridge publishes `prov.file_written` with `generation: "call"`, the call ref, the file identity with `producer: "file_tool"`, the model of `by`, and no step ref

#### Scenario: A download reaches the kernel

- **WHEN** the harness emits `download` for `acme/pipelines` at a commit, with two files
- **THEN** the bridge publishes `prov.files_downloaded` with the two files and their sources, and the kernel records `files_downloaded`

#### Scenario: Another model answered than the asked one

- **WHEN** the harness emits `add-block` with `by` `{ model: "claude-small", askedModel: "claude-test" }`
- **THEN** the bridge publishes `prov.report_block_added` with `anthropic/claude-small` as `model` and `anthropic/claude-test` as `askedModel`

#### Scenario: A bridge defect never fails the tool

- **WHEN** the bridge throws on an emit
- **THEN** the harness guard logs the throw, and the report tool completes

#### Scenario: An approval names the person

- **WHEN** the harness emits `approve-plan` for run `r1`
- **THEN** the bridge publishes `prov.plan_approved` with the user actor, no model, and the approval ref of `r1`
