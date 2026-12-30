# prov-run-events Specification

## Purpose
The execution events and the report events of the provenance bus, and how the recorder writes them into the signed provenance document. Each event becomes a deterministic PROV record, and a replay of the same event adds nothing. The report events go through the provenance kernel, on the same path as the core events.

## Requirements

### Requirement: Execution-level provenance events exist in the bus contract

The `BusEvent` union SHALL carry six execution-level provenance events, each scoped
by `analysisId` and stamped with a `ProvActor`. Timestamps in these payloads are
epoch-milliseconds observed by the harness, never minted by the cli recorder. A
workflow body reads its checkpointed clock, thus a replay gives the same values. The
run canceler reads the wall clock one time for the end events of a run that it
cancels, because no replay fires them again:

- `prov.run_started` — carries `run: ProvRunRef { runId, planSummary?, startedAtMs }`.
- `prov.run_completed` — carries `outcome: ProvRunOutcome { runId, status,
  completedAtMs, durationMs? }` where `status` is the harness's terminal run
  vocabulary: `"completed" | "partial" | "failed" | "canceled"`.
- `prov.step_completed` — carries `outcome: ProvStepOutcome { runId, stepId, status,
  completedAtMs, durationMs? }` where `status` is the step-settlement vocabulary
  `"completed" | "failed" | "canceled"`, `model: (ProvModelId | null)[]` — each model
  that answered in the step, `null` for one that nobody recorded — and `askedModel:
  ProvModelId[]`, the asked ones where another one answered.
- `prov.command_executed` — carries the owning `step: ProvStepRef`, `command:
  ProvCommandRef`, and a `ProvActModel` `{ model: ProvModelId | null, askedModel? }`: the
  model that wrote the call. `ProvCommandRef` has one variant,
  `{ kind: "command"; command; args?; exitCode; durationMs?; scriptPath?; outputs:
  ProvFileKey[]; inputs: ProvCommandInputRef[] }`, where `ProvFileKey` is the
  `(path, hash)` pick of
  `ProvFileRef` and `ProvCommandInputRef` is `{ path, hash, source: "input" |
  "project" | "artifact" | "own", fileId?, analysisId? }` — `"own"` marks a resolved intra-step
  self-read (a chain edge the step-level vocabulary never carries). The
  `kind: "command"` discriminator literal stays for wire stability. A file-tool
  write is not a command event. It rides `prov.file_written` with the `call`
  generation arm. One event per surviving producer group (last-write-wins per output
  path upstream). The payload SHALL NOT carry the producer's observation timestamp —
  it is re-minted on workflow re-execution and MUST NOT reach identifiers or formal
  positions.
- `prov.file_written` — carries `model: ProvModelId`, `file: ProvFileRef { path,
  hash, size, producer }`, and `generation: "command" | "step" | "call"` — which
  activity owns the file's generation edge. A `call` event carries
  `call: ProvCallRef { invocationId, tool, threadId? }`. A step-scoped event
  carries `step: ProvStepRef`, and a `step` generation requires it. A session
  write carries no step ref. The bridge's bucket decision rides the event so the
  recorder never infers it across events. A step-scoped
  `path` SHALL be analysis-scoped (`runs/{runId}/{stepId}/…`).
- `prov.input_used` — carries the reading `step: ProvStepRef` and `input:
  ProvUsedInputRef { path, hash, source, fileId?, analysisId? }` with `source ∈ "input" |
  "project" | "artifact"` — the STEP-level attested-inputs registry, unchanged by the
  command-level edges (deliberate redundancy; see the builders requirement).
  In both input refs, `analysisId` names the analysis that produced a file of a sibling
  read, and the `path` is relative to that analysis (P1 of the harness). A read of the
  own tree or of a project file carries no `analysisId`.

`ProvModelId` SHALL be the vendor-qualified `{provider}/{model}` name (the
convention model ecosystems use — e.g. `anthropic/claude-opus-4-8`,
`openai/gpt-5`), enforced as a template-literal string type. The model part is
the id of the model that answered, as the harness names it (never the configured one);
a model that nobody recorded is `null`. A recorded model whose provider is absent
or not a valid vendor slug uses `unknown` as its provider prefix (never derived
from the model id). The provider part is the provider slug recorded with the
reply, using the open vocabulary of `model-connection`. The bridge SHALL NOT
infer a provider from the model id. The payload SHALL
NOT carry API keys, credentialed URLs, or prompt content.

The domain types SHALL live in `src/types/prov.ts` and the events in
`src/types/events.ts`, following the one-event-per-domain-action bus rule. The bus
telemetry projection SHALL surface identifying fields for each event; for
`prov.command_executed`: runId + stepId + the command string + output
count + the model id; for `prov.step_completed`: runId + stepId + status + the
model id; for `prov.file_written`: the path + the producer + the generation arm +
the tool of a call + the model id.

#### Scenario: A command execution crosses the bus with its full facts

- **WHEN** a step's registration contains a producer group for `Rscript scripts/de.R` (exit 0) that read one data input and wrote two files
- **THEN** the bus receives one `prov.command_executed` whose `command` variant carries the command string, exit code, the script path, both outputs as `(path, hash)` keys, the command-scoped input refs, and the model that drove the step — and no observation timestamp

#### Scenario: A sibling read names its producer

- **GIVEN** analyses `a1` and `a2` of one project
- **WHEN** a step of `a1` reads `/a2/runs/r1/s1/output/x.csv`
- **THEN** the `prov.input_used` event carries `path` `runs/r1/s1/output/x.csv` and `analysisId` `a2`

#### Scenario: A file-tool write is a call-generation file event, not a command

- **WHEN** an agent `write_file` produced `scripts/de.R`
- **THEN** the write crosses as `prov.file_written` with `generation: "call"`, `call: { invocationId, tool: "write_file" }`, the step ref, and the model — and no `prov.command_executed` references it

#### Scenario: The model reference never carries credentials

- **WHEN** any `prov.step_completed`, `prov.command_executed`, or `prov.file_written` event is emitted
- **THEN** its `model` carries only the recorded provider slug (or `unknown`) and the resolved model id — no API key, no credentialed URL, no prompt content

### Requirement: Document builders append deterministic, PROV-valid execution records

The provenance kernel (`@inflexa-ai/prov-kernel`) SHALL append the six execution
statement sets — run started, run completed, step completed, command executed, file
written, input used — to an analysis's live document, dispatched through
`applyProvEvent` (the cli calls no builder directly). Runs, steps, command
executions, and file-tool calls SHALL be recorded as PROV **activities**; files and
used inputs as PROV **entities**:

- run started / run completed / input used: unchanged from the
  prior revision (payload-sourced formal times; step-level used edges).
- step completed: the step activity as before (payload-sourced end time,
  terminal status, `wasInformedBy` the run, `wasAssociatedWith` the actor's agent),
  PLUS the model-agent records for the event's `model` (see below) and a
  `wasAssociatedWith(stepQn, modelAgentQn)` edge.
- command executed: a command activity (`prov:type: inflexa:Command`) carrying the
  execution facts as attributes (`inflexa:command`, `inflexa:args` when the argument
  vector is non-empty, `inflexa:exitCode`, `inflexa:durationMs`) and NO formal times;
  `wasInformedBy` the step activity; `wasAssociatedWith` the actor's agent AND the
  model agent for the event's `model`; a `used` edge per
  command-scoped input (including the script entity when `scriptPath` is present);
  and `wasGeneratedBy(fileQn, cmdQn)` for each output — the generation authority for
  produced files.
- file written: records the file entity, `wasAttributedTo`, and
  `wasDerivedFrom(file, analysis)` as before. The generation edge follows the
  event's arm. `generation: "step"` writes `wasGeneratedBy(fileQn, stepQn)` — a
  leaf file with no producing activity. `generation: "call"` first appends a
  deterministic `inflexa:FileToolWrite` call activity, keyed on the invocation
  id and the scope (the step key, or else the thread). The call activity
  carries `inflexa:tool`, `inflexa:invocationId`, the optional
  `inflexa:threadId`, and NO formal time. A call that wrote a rendered template
  script also carries the facts of the render: `inflexa:template`,
  `inflexa:templateLabel`, `inflexa:method`, `inflexa:methodLabel`,
  `inflexa:snapshot`, `inflexa:templateSettings` and `inflexa:templateOverrides`
  as JSON text, and `inflexa:environmentMatch`. Each other call carries none. It takes the actor association and
  the model-agent association. With a step ref, it is `wasInformedBy` the
  step. The call generates the file. A produced file's
  (`generation: "command"`) generation
  comes exclusively from the command-executed statements; exactly one generation
  edge SHALL exist per file entity.

The model-agent records: one PROV agent per distinct `{provider}/{model}` name
under the deterministic QName `inflexa:agent-model-{digest(name)}`, typed BOTH
`prov:SoftwareAgent` and `inflexa:Model`, carrying the qualified name as its ONLY
identity attribute (`inflexa:model`, plus `prov:label`) — the provider lives
inside the name, never as a separate closed attribute; plus one
`actedOnBehalfOf(modelAgentQn, responsibleAgentQn)` delegation — the
model acted on behalf of the event's responsible agent (the CLI the user directed) —
under a deterministic id derived from both agent digests. Model-agent
`wasAssociatedWith` edges SHALL reuse the existing association id templates,
disambiguated by the agent digest, so the CLI-agent and model-agent associations on
one activity coexist and re-emission dedups.

The command activity QName SHALL be deterministic from the group's OUTPUT SET —
`inflexa:cmd-{runId}-{stepId}-{digest(sorted output (path, hash) pairs)}` — never
from producer object identity or observation timestamps (both vary across workflow
re-execution, while the surviving output set is replay-stable because the upstream
collector is last-write-wins per path). The call activity QName SHALL be
deterministic from the invocation id and its scope:
`inflexa:call-{digest("{runId}|{stepId}|{invocationId}")}` with a step ref, else
`inflexa:call-{digest("{threadId}|{invocationId}")}`. An invocation id is
replay-stable, but it is unique per agent loop only. Every relation record SHALL carry a
deterministic identifier derived from its endpoint tuple, and relation records SHALL
carry NO formal time.

#### Scenario: Intra-step chains resolve through the shared entity space

- **WHEN** command A writes `output/de_results.csv` and command B (same step) reads it and writes `figures/heatmap.png`, and both groups are appended
- **THEN** the unified document contains one `de_results.csv` entity that is `wasGeneratedBy` command A's activity AND `used` by command B's activity, and `heatmap.png` is `wasGeneratedBy` command B — the chain A → file → B is walkable

#### Scenario: Exactly one generation edge per file

- **WHEN** a step registers a command-produced file, a call-written file, and one leaf file (no producer record)
- **THEN** the produced file's sole `wasGeneratedBy` references its command activity, the call-written file's references its call activity, and the leaf file's references the step activity
- **AND** no file entity carries two generation records

#### Scenario: Duplicate command emission dedups by the output-set QName

- **WHEN** the same `prov.command_executed` event is recorded twice (workflow re-execution) and the document is unified
- **THEN** the document contains one command activity under the output-set QName and one of each of its relation records — not two

#### Scenario: Duplicate call emission dedups by the invocation-scoped QName

- **WHEN** the same call-generation `prov.file_written` event is recorded twice (workflow re-execution) and the document is unified
- **THEN** the document contains one call activity under the invocation-scoped QName and one of each of its relation records — not two

#### Scenario: The call of a rendered script carries the facts of the render

- **WHEN** a call-generation `prov.file_written` carries a call whose render names `tpl-deseq2-two-group@1.0.0`
- **THEN** the call activity carries `inflexa:template` `tpl-deseq2-two-group@1.0.0`, the method, the snapshot, the settings and the overrides as JSON text, and the environment match

#### Scenario: A step activity is associated with both the CLI and the model

- **WHEN** a `prov.step_completed` carrying `model: "anthropic/claude-sonnet-4-5"` is recorded and the document is unified
- **THEN** the step activity has two `wasAssociatedWith` edges — one to `inflexa:agent-system` and one to the model agent — and the model agent is typed `prov:SoftwareAgent` + `inflexa:Model`, carries `inflexa:model`, and `actedOnBehalfOf` the system agent

#### Scenario: One agent per distinct model, shared across steps and commands

- **WHEN** two steps and one command execution driven by the same model id are recorded and the document is unified
- **THEN** the document contains exactly ONE model agent under the deterministic QName, one delegation record, and three model associations (one per activity)

#### Scenario: The qualified name is the whole identity — no separate provider attribute

- **WHEN** a step driven by `anthropic/claude-opus-4-8` is recorded
- **THEN** its model agent carries `inflexa:model: "anthropic/claude-opus-4-8"` as its only identity attribute — the provider is inside the name, and no `inflexa:provider` attribute exists

#### Scenario: Duplicate model-agent emission dedups

- **WHEN** the same `prov.step_completed` (same model ref) is recorded twice (workflow re-execution) and the document is unified
- **THEN** the document contains one model agent, one delegation record, and one model association for the step — not two

### Requirement: Replay-idempotent recording

Recording SHALL be replay-idempotent: re-emitting an execution-level event (as DBOS
workflow re-execution does on recovery) MUST NOT structurally duplicate PROV
records — after `unified()`, the document SHALL contain one record set per
deterministic identifier (elements AND relations) regardless of how many times the
same event was recorded. A step that started before this change and ends again after it can add `unknown/<model>` beside the earlier `<provider>/<model>` because its old checkpoint has no provider. Additionally, a conflicting single-valued attribute
MUST NOT prevent persistence: the cli's `unified()` invocations on the persistence
and export paths SHALL pass the kernel's `PROV_UNIFY_OPTIONS`, which keep the
last-recorded value of a formal attribute, of `inflexa:status`, and of
`inflexa:durationMs`. Thus each value that a newer terminal outcome carries
replaces the value of the earlier outcome. A run start is the exception: recording
SHALL stamp `prov:startTime` only when the run activity has none, so a re-emitted
`prov.run_started` keeps the first start.

#### Scenario: Duplicate emission dedups by deterministic identifier

- **WHEN** the same `prov.run_started` and `prov.step_completed` events are emitted twice and the document is flushed and unified
- **THEN** the serialized document contains one run activity, one step activity, and ONE of each relation record — not two

#### Scenario: A formal-time conflict cannot poison the flush

- **WHEN** the live document somehow holds two same-QName activity records whose formal times differ (a defect upstream of the builders' determinism)
- **THEN** the flush still unifies, signs, and persists — the last-recorded time survives — rather than throwing on every retry and leaving the analysis permanently unflushable

#### Scenario: A newer terminal outcome replaces the earlier one

- **WHEN** a `canceled` outcome and then a `completed` outcome, each with a duration, are recorded for one run
- **THEN** the run activity holds only the status, the duration, and the end time of the `completed` outcome

#### Scenario: A second run start keeps the first start time

- **WHEN** `prov.run_started` is recorded twice for one run with two different start times
- **THEN** the run activity holds only the first start time

### Requirement: Execution events flow through the existing recorder and signing path

The provenance recorder SHALL handle the four execution events exactly as the
analysis-lifecycle events: load-or-create the live document for `event.analysisId`,
strip the bus envelope and append via the kernel's `applyProvEvent`, mark dirty, and
debounce-flush through the unchanged chain-hash + Ed25519 signing path. Events whose
`analysisId` has no analysis row SHALL be dropped (the existing recorder guard).
Signing failure SHALL crash the flush — provenance is never degraded to unsigned. A
`prov.*` bus member whose stripped shape has no kernel event counterpart SHALL be a
compile-time error, not a silently dropped record.

#### Scenario: Bus emission lands in the signed column

- **WHEN** `prov.run_started`, `prov.step_completed`, and `prov.file_written` are emitted for a known analysis and the recorder flushes
- **THEN** `analyses.provenance` holds a PROV-JSON document containing the run, step, and file records, with the chain hash and signature updated

#### Scenario: Unknown analysis is dropped silently

- **WHEN** an execution event references an `analysisId` with no analysis row
- **THEN** the recorder ignores the event and no document is created or modified

### Requirement: An unattributable script path is recorded on the activity

`appendCommandExecuted` SHALL stamp `inflexa:unresolvedScript` on the command
activity when it cannot resolve a `command` group's `scriptPath` against the
group's own outputs or its inputs, instead of dropping the path silently.
It SHALL still mint no entity and no `used` edge for the unresolved path — the
existing no-dangle rule stands; the gap becomes activity metadata, not a graph
node. The attribute SHALL be deterministic from the event payload, so replay
re-emission writes the identical value and dedups under `unified()`.

#### Scenario: An unresolvable script leaves a trace

- **WHEN** a `prov.command_executed` event carries `scriptPath: "scripts/de.R"` and no output or input `(path, hash)` of the group matches that path
- **THEN** the command activity carries `inflexa:unresolvedScript: "scripts/de.R"`, no entity exists for the path, and the activity has no script `used` edge

#### Scenario: A resolvable script is unchanged

- **WHEN** the group's inputs include `(scripts/de.R, sha256:…)` and `scriptPath` is `scripts/de.R`
- **THEN** the script's `used` edge is written exactly as before and no `inflexa:unresolvedScript` attribute appears

#### Scenario: Replay re-emission dedups

- **WHEN** the same `prov.command_executed` event is appended twice (workflow re-execution)
- **THEN** the flushed document carries the attribute once, on one activity record

### Requirement: Report provenance events exist in the bus contract

The `BusEvent` union MUST carry the report provenance family, each member scoped by `analysisId` and stamped with a `ProvActor`. Each member also carries a `ProvActModel`, the model that wrote the tool call of the act. A `prov.session_created` that no agent started carries none:

- `prov.session_created` — carries `session: { threadId, kind: "conversation" | "report", parentThreadId? }`. One member records both session kinds, because to start a session is one domain action and the kind is its data.
- `prov.report_block_added`, `prov.report_block_changed`, `prov.report_block_removed`, `prov.report_block_moved` — each carries `threadId`, `blockId`, and `blockKind`.
- `prov.report_title_set` — carries `threadId` and `title`.
- `prov.report_derivation_run` — carries `threadId`, `outputPath`, `outputHash`, `scriptHash`, and `sources` as `(path, hash)` pairs.
- `prov.report_previewed` — carries `threadId` and `documentHash`.
- `prov.report_version_recorded` — carries `threadId`, `versionId`, and `replaced`.

The payload ref types MUST come from `@inflexa-ai/prov-kernel`, re-exported through `src/types/prov.ts` like the core refs, because the kernel owns the dialect shapes. The events live in `src/types/events.ts`. The bus telemetry projection MUST surface identifying fields for each member: the thread id, plus the block id and its kind, the version id, or the output path where the member carries one. The payload MUST NOT carry API keys, credentialed URLs, or prompt content.

#### Scenario: A report session creation crosses the bus

- **WHEN** the harness reports a created report session with its parent thread
- **THEN** the bus receives one `prov.session_created` whose session carries the thread id, the kind `report`, and the parent thread id

#### Scenario: A block act crosses the bus

- **WHEN** the harness reports a changed chart block
- **THEN** the bus receives one `prov.report_block_changed` with the thread id, the block id, and the kind `chart`

### Requirement: The recorder maps the report family through the kernel

The recorder MUST send every report member through `toKernelEvent` and `applyProvEvent`, the same path the core family walks. No host-side mapping branch exists, and the recorder holds no report builders. The kernel arms own the statements: the typed lifecycle actions, the report entity, the version entity, and the first-declaration guards. The flush, the chain hash, and the signing path MUST NOT change. The existing recorder guard drops an event whose `analysisId` has no analysis row, and a builder throw logs and returns.

#### Scenario: A report session lands in the signed document

- **WHEN** `prov.session_created` with kind `report` reaches the recorder and the document flushes
- **THEN** the stored document holds the `inflexa:Report` entity, the `inflexa:CreateSession` action, and the unchanged signing columns beside them

#### Scenario: A version record attaches to its report

- **WHEN** `prov.report_version_recorded` reaches the recorder for a thread with a report entity
- **THEN** the document holds an `inflexa:ReportVersion` entity attributed to that report entity

#### Scenario: A double emit stays one record

- **WHEN** two `prov.session_created` events with kind `report` arrive for one thread
- **THEN** the flushed document holds one generation edge and one attribution on the report entity

#### Scenario: The whole family compiles through the kernel

- **WHEN** a new `prov.*` member lands without a kernel counterpart
- **THEN** the build fails in the kernel dispatch, for a report member and a core member alike

### Requirement: The provenance kernel is the format authority

The cli SHALL produce every core provenance statement exclusively through
`applyProvEvent` of `@inflexa-ai/prov-kernel`, over a single document model constructed
with `createProvDocumentModel({ digest, mintActionId })` where `digest` is the cli's
historical derivation `Bun.hash(s).toString(36)` and `mintActionId` is `randomUUIDv7`.
The cli SHALL NOT carry its own copy of the QName derivations, the statement builders,
or the unify options. Two continuity invariants bind the kernel adoption to existing
local documents, which are immutable and signed:

- **Digest.** The injected digest SHALL remain the historical `Bun.hash(s).toString(36)`
  expression, so every QName that embeds the digest is byte-identical to the QNames existing
  documents embed. The expression SHALL be pinned by a test against literals captured
  from the pre-kernel implementation.
- **System-agent identity.** The system actor SHALL pass `label: "inflexa cli"`, the string
  the pre-kernel builder hard-coded.

An install of the cli SHALL hold one copy of tsprov, because the document classes of two copies
are not equal. The cli SHALL NOT migrate a stored document to the form of a later serializer:
its text is signed, and it changes only when the recorder writes the document again.

One forward delta is accepted: the kernel omits `inflexa:args` when a command's argument
vector is empty, where the pre-kernel code wrote `inflexa:args: ""`. Re-emission into an
existing document SHALL converge (the old value survives `unified()`; no duplicate
activity), and new documents never carry the attribute.

#### Scenario: The pre-kernel compatibility fixture verifies and rehydrates

- **WHEN** the kernel's `verifyProvenance` and the model's `loadDocument` run against the checked-in fixture generated by the pre-kernel implementation (its PROV-JSON, first-flush chain hash, and signature)
- **THEN** verification returns `valid` and the document rehydrates without error

#### Scenario: Replaying the fixture's execution events dedupes into it

- **WHEN** the fixture's execution events are re-applied through `applyProvEvent` onto the rehydrated document and it is unified
- **THEN** the document is structurally unchanged (modulo serializer-assigned blank-node numbering, and each number as text with the same value): no duplicate entities, agents, or activities, no new anonymous relations, and every QName stable

#### Scenario: A stored document of an earlier serializer keeps its values

- **GIVEN** an analysis whose stored document is signed output of tsprov 0.6.0
- **WHEN** the provenance routes verify it, walk its lineage, and summarize its run
- **THEN** the verification returns `valid`, and the lineage and the summary give the sizes, durations, and exit codes that the document gave with tsprov 0.6.0

#### Scenario: A write continues the chain of a stored document of an earlier serializer

- **GIVEN** an analysis whose stored document is signed output of tsprov 0.6.0
- **WHEN** the recorder appends an event and flushes
- **THEN** the previous chain hash is the one of the stored document, the verification returns `valid`, each number is text, and the summary of the run is equal to the summary before the write

#### Scenario: Empty args converge instead of corrupting

- **WHEN** a `prov.command_executed` whose `args` is `[]` is re-applied onto a document whose pre-kernel record carries `inflexa:args: ""` and the document is unified
- **THEN** one command activity remains, still carrying the old `""` value — while a fresh kernel-built document from the same event carries no `inflexa:args` attribute

### Requirement: A plan approval crosses the bus and lands through the kernel

The `BusEvent` union MUST carry `prov.plan_approved`, scoped by `analysisId`. It carries the person actor and `approval: { threadId, planId, runId, approvedAtMs }`. It carries no model. The ref type MUST come from `@inflexa-ai/prov-kernel`, re-exported through `src/types/prov.ts`.

The recorder MUST map the member through `toKernelEvent` and `applyProvEvent`, the same path as each other member. The bus telemetry projection MUST surface the thread id, the plan id, and the run id.

#### Scenario: An approval lands before the start of its run

- **GIVEN** an analysis document that received `prov.run_started` for run `r1`
- **WHEN** `prov.plan_approved` for `r1` reaches the recorder with an `approvedAtMs` before the start of `r1`
- **THEN** the flushed document holds the approval action with the user agent, at a time before the start time of `r1`

### Requirement: A user agent has an opaque id

The cli SHALL key the user agent by `u-` plus the first 16 hexadecimal digits of the SHA-256 of
the OIDC subject (`sub`) of the stored session. The cli SHALL NOT pass an email to the kernel, as
the id or as an attribute. A session that gives no subject SHALL give the anonymous agent.

The id is a pseudonym of one account. The hash has no salt, thus each machine that uses the account
gives the same agent, and a reader who has the subject, or who can guess it, can confirm that it
matches. An identity provider can make the subject from the email or from a login name.

The cli SHALL NOT rewrite a stored document. A document that an earlier version recorded keeps the
agent that an email keys. The next user action adds the opaque agent, thus one person then has more
than one user agent in that document. `prov export --deidentify` removes the email of the earlier agent.

#### Scenario: A signed-in user records an action

- **WHEN** a user with a stored session creates an analysis
- **THEN** the user agent of the document is `inflexa:agent-user-u-<16 hex>`, and the document holds no email of the user

#### Scenario: The email of the account changes

- **WHEN** two sessions hold the same subject and different emails
- **THEN** both give the same user agent

#### Scenario: The subject holds an email

- **WHEN** the identity provider of the user puts an email inside the subject
- **THEN** the user agent holds only the hash, and `prov audit-phi` reports no finding for it

#### Scenario: A session with no subject

- **WHEN** the stored session holds an email and no subject
- **THEN** the action goes to the anonymous agent

#### Scenario: A stored document that holds an email

- **GIVEN** a stored document whose user agent an email keys
- **WHEN** the same user does an action
- **THEN** the document holds the earlier agent unchanged and the opaque agent, and its earlier relations keep the earlier agent
