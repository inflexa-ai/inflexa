# data-profile-init Specification

## Purpose

Define the data-profile workflow — the per-analysis pass that characterizes the
input files so downstream planning has a real data context to reason over. The
workflow runs the `data-profiler` sandbox agent inside a DBOS-durable body, then
indexes the profile into the analysis vector store, and stores a result snapshot
in the `data_profile_status` ledger.

**Input materialization is the embedder's responsibility, not core's.** The
harness is a host-agnostic library whose every embedder wires its seams at a
composition root, and input staging differs by embedder — a hosted service
downloads from object storage; the CLI copies or links local files. Staging is
therefore a precondition the caller establishes *before* invoking core, not a
capability core invokes: the harness holds no stager and declares no staging
seam, and no core code calls stage. The workflow body assumes the
`data/inputs/` tree is already populated and scans that tree — it never downloads.
The embedder hands a `StagedInputSummary` in `DataProfileWorkflowInput.inputSummary`:
the file count, the total bytes, and the input signature that the embedder computes
with `computeInputSignature`. The summary has a fixed width, thus the DBOS workflow
input does not grow with the file count. Because inputs are
immutable and staged exactly once before the run starts, staging need not be a
durable step — a run recovered on another pod finds the tree already present. A
staging failure is a caller-side condition: the caller marks the profile failed
and never triggers the workflow, so nothing is authorized and nothing must be
revoked.

The agent delivers its result exclusively through a terminal `submit_profile`
tool, run via `runWithSalvage` (see the harness-agent-loop spec); the tool input
is validated against `ProfileSubmissionSchema`, so there is no message-text JSON
parsing. The profiler sandbox has a small fixed size, and the dataset's
`domain`/`subtype` are free-form strings, not a fixed enum.

## Requirements

### Requirement: Core profiles an already-staged input tree

The workflow body SHALL assume the `data/inputs/` tree is already populated and
SHALL profile the files of that tree. The workflow input SHALL carry the
`StagedInputSummary` in `DataProfileWorkflowInput.inputSummary`, and not one entry
for each file. The harness SHALL hold no stager and declare no staging seam, and the
body SHALL NOT download input files. When the summary counts zero files the body
SHALL complete the profile as a no-op without starting a sandbox.

#### Scenario: Body profiles the staged tree without downloading

- **WHEN** the body runs with an `inputSummary` whose `count` is not zero
- **THEN** it scans and profiles the staged tree and performs no download

#### Scenario: An empty input set completes as a no-op

- **WHEN** the body runs with an `inputSummary` whose `count` is zero
- **THEN** it marks the profile completed, revokes the run authorization, and starts no sandbox

### Requirement: The staged-input manifest carries the size and mtime of each file

Every `StagedInput` of the embedder's manifest SHALL carry `mtimeMs: number` — the
source file's last-modification time in epoch milliseconds — alongside `size`. It carries no
content hash: staging reads no file content. Together `(fileId, size, mtimeMs)` feed the
kept-files `inputSignature` that the embedder computes with `computeInputSignature` and hands to
the trigger in the `StagedInputSummary`. A completed profile persists it verbatim: the audit
record of which bytes the profile covered. Nothing compares it against a later manifest
(see the data-profile-rerun spec).

`mtimeMs` SHALL be a value the embedder already holds when it produces the manifest: the CLI reads it
from the `stat` it performs to record `size`; a managed service supplies the object store's
last-modified epoch. The harness treats it, like `fileId`/`key`/`mountName`, as an opaque label — it
never interprets, compares, or validates it, and it never reads the source filesystem.

#### Scenario: The manifest element carries size and mtime

- **WHEN** an embedder constructs a `StagedInput` for a source file
- **THEN** the element SHALL carry the file's `size` in bytes and its `mtimeMs` in epoch milliseconds

#### Scenario: The harness does not interpret the signature

- **WHEN** the data-profile workflow consumes an `inputSummary`
- **THEN** it SHALL persist its `signature` verbatim as the input signature of the completed result
- **AND** it SHALL NOT stat the source file, compare mtimes, or reject a summary on the basis of them

### Requirement: The profiler sandbox has a fixed size

The body MUST acquire the lease of the profile only when a header readout needs a sandbox, that is, when an unwrapped readout target is an HDF5-family container (HDF5, h5ad, loom) or a PDF. A profile workflow that started before this requirement MUST replay the acquire and the readouts of its first run. Then the body MUST acquire the lease before the readouts. The size of the request MUST be `DATA_PROFILE_RESOURCES`, `{ cpu: 2, memoryGb: 4 }`, and it MUST NOT depend on the input bytes. The profiler reads headers and container footers, and it inspects one example file for each group. It never reads a whole file, thus a size from the input bytes asked for memory that the profile does not use.

When no readout needs a sandbox, the body MUST NOT acquire a lease, and the profiler agent MUST start with no sandbox. The agent acquires the lease with `acquire_sandbox` when it needs a command that the host tools cannot do. The lease key is the id of the profile workflow, thus the body and the agent use one lease. The first message of the agent MUST say whether a sandbox is held, and its size when one is held. The body MUST release the lease at the end of the profile, also after a failure.

The header readouts run in the body, not in a step. A recovery of the profile workflow after a stop during or after its readouts MUST NOT run the Parquet readout in the host again, and the header of the Parquet file then carries the reason `readout skipped after a restart: acquire a sandbox to read this file`. A step MUST record the result of the readouts, thus a recovery after their end gives the agent the same first message.

#### Scenario: A profile of host-readable inputs leases no sandbox

- **GIVEN** a staged tree of a CSV table, a text file, a VCF file, a BAM file, and a Parquet file
- **WHEN** the body profiles the tree
- **THEN** the body acquires no lease
- **AND** the header of each of these files carries the fields that the host read
- **AND** the first message of the profiler says that no sandbox is held

#### Scenario: A profile with an HDF5 input leases one sandbox

- **GIVEN** a staged tree that holds an h5ad file and a CSV table
- **WHEN** the body profiles the tree
- **THEN** the body acquires one lease of `{ cpu: 2, memoryGb: 4 }` before the header readouts
- **AND** the readout of the h5ad file runs in the sandbox of that lease
- **AND** the first message of the profiler names the size of the lease

#### Scenario: A profile with a PDF input leases one sandbox

- **GIVEN** a staged tree that holds a PDF file
- **WHEN** the body profiles the tree
- **THEN** the body acquires one lease of `{ cpu: 2, memoryGb: 4 }`, and the readout of the file runs in the sandbox of that lease

#### Scenario: The replay of a profile that started before the change

- **GIVEN** a profile workflow that started before this requirement, with a DOCX input and no other container input
- **WHEN** the workflow replays
- **THEN** the body acquires the lease before the readouts, and the DOCX readout runs in the sandbox, as in its first run

#### Scenario: A recovery skips the Parquet readout in the host

- **GIVEN** a profile workflow with a Parquet input and a CSV table that stopped after it reached its header readouts
- **WHEN** the workflow recovers
- **THEN** the body does not read the Parquet file in the host, and its header carries the reason `readout skipped after a restart: acquire a sandbox to read this file`
- **AND** the header of the CSV table carries the fields that the host read

#### Scenario: A recovery after the readouts keeps the first message

- **GIVEN** a profile workflow with a Parquet input that stopped after its header readouts ended
- **WHEN** the workflow recovers
- **THEN** the first message of the profiler is the same as in the first run, with the Parquet header that the first run read

#### Scenario: A large input does not raise the size

- **WHEN** the staged tree holds a 100 GB BAM file and an HDF5 file
- **THEN** the body acquires `{ cpu: 2, memoryGb: 4 }`

#### Scenario: The profiler agent uses the lease of the body

- **GIVEN** a profile body that acquired its lease with the fixed size for an HDF5 readout
- **WHEN** the profiler agent calls `execute_command`
- **THEN** the command runs on the machine of that lease, and the agent did not call `acquire_sandbox`

#### Scenario: The profiler agent acquires a sandbox for a command

- **GIVEN** a profile body that acquired no lease
- **WHEN** the profiler agent calls `execute_command`
- **THEN** the call gives an error that tells the agent to call `acquire_sandbox`
- **AND** after `acquire_sandbox`, the command runs on the lease of the profile

#### Scenario: A failed profile releases its lease

- **WHEN** the profile reaches `failed` after the body acquired its lease
- **THEN** the body releases the lease, and the machine goes away

### Requirement: Dataset domain and subtype are free-form classifications

`ProfilerOutputSchema` SHALL classify the dataset with a free-form `domain`
string and an optional free-form `subtype` string — not a fixed enum and not a
separate omics-classification schema. The profiler SHALL set `domain` to the
scientific domain appropriate to the data it profiled (e.g. `"transcriptomics"`,
`"cheminformatics"`).

#### Scenario: Chemical data is classified as cheminformatics

- **WHEN** the profiler processes an SDF file of molecular structures
- **THEN** it sets `domain: "cheminformatics"` and the file's `dataType` to `"molecular-structures"`

#### Scenario: Any domain string validates

- **WHEN** a profile sets `domain` to an arbitrary scientific-domain string
- **THEN** `ProfilerOutputSchema` validation passes

### Requirement: Profile outputs are indexed and snapshotted

On success the body SHALL index the profile into the analysis vector store, and store a
result snapshot in the `data_profile_status` ledger via `completeDataProfile`. The
profiler's scratch scripts SHALL be confined to `runs/data-profile/profile`.

The body MUST revoke the run authorization on each terminal path: success, no-op,
failure, and a cancel. A pause is not a terminal path (see "The profile pauses in place").
On a cancel, the body revokes and then passes the cancel through (see "A host stops the profile").
`RunAuthorizer.revoke` is a notice (see the `host-hooks`
capability). If `revoke` gives an `err`, the body MUST log the reason at the error
level. The terminal outcome of the profile MUST NOT change.

Indexing SHALL be tiered three ways. The body SHALL index one entry per group under
`type: "input-group"`, one entry per dimension under `type: "input-dimension"`, and one
entry per **annotated member** under the existing `type: "input"` — a member the agent
wrote an individual annotation for is searchable by it; members without annotations are
reachable through their group and the filesystem. The body SHALL NOT index every member:
thousands of near-duplicate entries composed from the same group text add recall noise,
not recall.

Index entry text SHALL be composed deterministically from the group's submitted meaning
and description, the dimension's observations, and the member's annotation. No index entry
requires a model call. The index SHALL remain a pure projection, rebuildable from the tree
and the persisted profile — so indexing SHALL REPLACE rather than merge: the entries the
profile's own tiers hold are cleared before the rebuild, because an upsert keyed by entry
id leaves a renamed group, a dropped dimension, and a de-annotated member searchable
forever. The clearing SHALL be scoped to the tiers a profile writes; step outputs,
summaries, and syntheses SHALL be untouched.

Embedding and upsert SHALL be batched. The embedding and vector-store interfaces accept
arrays, and issuing one request per entry makes indexing cost scale as a network round
trip per entry.

#### Scenario: Three tiers are written

- **WHEN** the body indexes a resolved profile with groups, dimensions, and member annotations
- **THEN** it SHALL write group entries, dimension entries, and one entry per annotated member
- **AND** SHALL NOT write entries for unannotated members

#### Scenario: A renamed group leaves no stale entry

- **GIVEN** an indexed profile
- **WHEN** the analysis is re-profiled and a group's name changes
- **THEN** the index SHALL hold the new group's entry and not the old one
- **AND** the step-output, summary, and synthesis entries SHALL remain

#### Scenario: Existing input searches keep working

- **WHEN** a consumer searches the vector store filtered to `type: "input"`
- **THEN** it SHALL match the annotated members of a profile written under this requirement

#### Scenario: Indexing does not scale as a round trip per entry

- **WHEN** the body indexes the profile
- **THEN** it SHALL issue batched embedding requests rather than one request per entry

#### Scenario: Authorization revoked on failure

- **WHEN** the body throws after the run is authorized
- **THEN** it marks the profile failed and revokes the run authorization

#### Scenario: A revoke failure does not change a completed profile

- **GIVEN** a `RunAuthorizer` whose `revoke` gives an `err`
- **WHEN** the body completes a profile
- **THEN** the profile row stays `completed`, and the body emits `Profile complete` and no `failed` activity
- **AND** the body logs the reason of the `err` at the error level

### Requirement: The snapshot is the profiler's full output, not a summary of it

`buildDataProfileResult` SHALL project the resolved profile into the persisted
`DataProfileResult` **totally** — every field the agent reported and every fact resolution
computed is carried through, not condensed. Concretely the snapshot SHALL carry:

- the dataset-level classification (`summary`, `domain`, `subtype`, `organism` with
  source and confidence, `tissue`, `cellType`, `condition`, `accessions`,
  `experimentalDesign`);
- the resolved `groups`: per group its meaning, role, category, description, derived
  count, display pattern, slots (token class, cardinality, bounded value sample — never
  full value enumerations), member annotations, and computed per-member companion
  completeness;
- the `dimensions` with their observations, reconciliation notes, and nesting relations;
- the partition accounting (kept, per-group, `unclassified`, quarantined with reasons);
- the operations recipe, keyed to scanner templates (see the data-profile-rerun spec);
- the input signature and `profiledAt`.

Computed facts and agent-authored caveats SHALL NOT mix: companion gaps, incomplete slot
crossings, and reconciliation deltas live in structured fields the resolution writes;
`caveats` is agent-authored only. `qualityAssessment.strengths` SHALL NOT be declared by
the record type — nothing ever consumed it — and a legacy row carrying the key SHALL
still render, the key ignored on read.

The writer SHALL emit `groups` and `dimensions` only; it SHALL NOT write `kinds` or
`axes`. Readers SHALL keep accepting legacy snapshots carrying `kinds`/`axes` — every
legacy field a reader still renders remains optional on read, a snapshot carries the
fields of its era, and a reader renders it rather than rejects it. A legacy field
nothing reads any more is retired from the record type outright, its key ignored on
rows that carry it. There SHALL be no schema version field: optionality is the
compatibility mechanism, and a discriminator would be a second mechanism answering the
same question.

The snapshot SHALL NOT carry a record per input file. The workspace filesystem is the
authoritative list of what exists; the snapshot carries structure and judgement.

#### Scenario: The persisted record carries the resolved structure

- **WHEN** the agent's operations resolve to groups over a tree with dimensions observed
- **THEN** `data_profile_result` SHALL carry the groups with derived counts and slots, the dimensions with observations, the partition accounting, and the operations recipe

#### Scenario: A legacy kinds-and-axes snapshot still reads

- **WHEN** a consumer reads a snapshot written under the previous model, carrying `kinds` and `axes`
- **THEN** it SHALL render the record, treating the absent new fields as not reported
- **AND** no version field SHALL be consulted, because none exists

#### Scenario: Strengths are gone from new rows and harmless in old ones

- **WHEN** a new profile is persisted
- **THEN** it SHALL NOT carry `qualityAssessment.strengths`, which the record type does not declare
- **AND** a legacy row carrying the key SHALL still render, the key ignored on read

#### Scenario: Computed facts are not caveats

- **GIVEN** a group where resolution found members missing an expected companion
- **WHEN** the snapshot is written
- **THEN** the gap SHALL appear in the structured completeness field, not appended to the agent's caveats

### Requirement: The profile is readable only through inspect_data_profile

There SHALL be no data-profile file anywhere in the workspace — the profiler's scratch
tree is deleted on completion, so the `cortex_analysis_state` row is the sole durable home
of an analysis profile, and the `cortex_index_root_profiles` rows are the sole durable home of
a source profile, one row for each source. The harness SHALL therefore expose an
`inspect_data_profile` tool that reads the source rows of the sources of the view of the
session when the view holds its project part and a row of those sources holds a
completed result, and that reads the analysis row otherwise (a session of a source scope reads
the row of its own source only), wired to the conversation agent and to **every** sandbox agent as
always-on substrate (see the harness-sandbox-agents spec), and its description SHALL tell
the agent that no profile file exists. With the source rows, the overview SHALL give one
entry for each profiled source of the view, with its source id and its name, and the
`groups` and `files` scopes SHALL take the `indexRootId` of one index root.

The tool SHALL be bounded by construction: `scope: "overview"` (the default) returns the
dataset-level facts and the partition accounting, `scope: "groups"` returns the groups
with their slots and the dimensions with their observations, and `scope: "files"` pages
the individually annotated member records (`page`, `pageSize`, default 20, max 100),
always reporting the true `total` and `hasMore`.

The tool SHALL distinguish the number of members annotated individually from the number
of files in the dataset, and SHALL report both, directing the agent to `scope: "groups"`
for structure and to the workspace listing tools for paths.

For a legacy snapshot the `groups` scope SHALL serve the stored `kinds` and `axes`,
labelled as authored under the previous model, rather than reporting the scope
unavailable — the structure exists and an agent SHALL NOT be told the dataset has none.

Every lifecycle state SHALL remain a data variant in the ok channel — `ready`, `stale`,
`pending`, `failed`, `absent` — with the failed-state semantics unchanged: a failure is a
past attempt, `failedAt` carries the recorded time or null, no underivable staleness
verdict is exposed, and a surviving prior profile is served as `stale` rather than
`failed`.

Every `staleReason` SHALL be a fact the ledger row states outright — an attempt is in
flight over a preserved prior result, or the most recent attempt failed over one.
`tryRerun` / `tryRetry` preserve `data_profile_result` precisely so a prior profile
stays servable, and reporting that is reporting the row.

A changed input set SHALL NOT be among the reasons. The tool reads the ledger rows and holds
no current input set, and re-profiling is invoked by the embedder that owns the input
mutation (see the data-profile-rerun spec) — so a row still reading `completed` is a row
nothing has superseded. Deriving a verdict here would re-decide, from strictly less
information, a question already answered by the party that watched the change happen.

#### Scenario: The groups scope returns the resolved structure

- **GIVEN** a completed profile over a tree resolved into groups with dimensions
- **WHEN** an agent calls `inspect_data_profile` with `scope: "groups"`
- **THEN** it receives the groups with derived counts, display patterns, and slots, and the dimensions with their observations

#### Scenario: A legacy snapshot's structure is served, labelled

- **GIVEN** a snapshot written under the previous model
- **WHEN** an agent calls `inspect_data_profile` with `scope: "groups"`
- **THEN** it receives the stored kinds and axes, labelled as authored under the previous model

#### Scenario: The overview carries the accounting

- **WHEN** an agent calls `inspect_data_profile` on a completed profile
- **THEN** the overview SHALL report the kept, unclassified, and quarantined counts alongside the classification

#### Scenario: An annotated-member count does not masquerade as the dataset size

- **GIVEN** a profile annotating 8 members out of thousands of files
- **WHEN** an agent calls `inspect_data_profile`
- **THEN** the result SHALL report both figures distinctly

#### Scenario: A changed input set is not reported as stale

- **GIVEN** a `completed` row whose seeded input set names files the stored profile never covered
- **WHEN** an agent calls `inspect_data_profile`
- **THEN** it receives `state: "ready"` and no `staleReason`

#### Scenario: A re-profile in flight is reported as stale

- **GIVEN** a row whose status moved to `running` while an earlier result is still stored on it
- **WHEN** an agent calls `inspect_data_profile`
- **THEN** it receives `state: "stale"` carrying the previous profile AND a `staleReason` naming the re-profile in flight

#### Scenario: A surviving prior profile is served as stale, not failed

- **GIVEN** a profile row whose latest attempt failed but which still carries an earlier result
- **WHEN** an agent calls `inspect_data_profile`
- **THEN** it receives `state: "stale"` with a `staleReason` naming the failed re-profile

#### Scenario: The source rows win over the analysis row

- **GIVEN** an analysis with a completed analysis profile, in a project with a completed profile of a source of the view
- **WHEN** an agent calls `inspect_data_profile`
- **THEN** it receives the source profiles of the sources of the view

#### Scenario: Each source has its own overview

- **GIVEN** a view with the completed profiles of `src1` and `src2`
- **WHEN** an agent calls `inspect_data_profile` with `scope: "overview"`
- **THEN** it receives one entry for `src1` and one for `src2`, each with its source id and its name

#### Scenario: The groups of one source

- **GIVEN** the same view
- **WHEN** an agent calls `inspect_data_profile` with `scope: "groups"` and `indexRootId: "src2"`
- **THEN** it receives the groups of `src2` only

### Requirement: Grouping the dataset is the agent's judgement, not the scan's

The groups and dimensions a profile carries SHALL be the agent's determination. The scan
supplies observations — detected sets, slots with value samples, formats, headers,
cross-set slot overlap (see the input-scan-manifest spec) — and the agent decides what
constitutes a group, which slots evidence a dimension, and what each represents.

The judgement SHALL be expressed exclusively through operations on the menu: `use` a
detected set as a group, `split` a set by a slot or by an explicit value mapping, `merge`
sets into one group, or `group` an explicit path list the scan left ungrouped. The agent
SHALL NOT author path patterns; pattern text in the stored profile is display-only,
derived from the scanner's templates.

Each group SHALL state **what one member of the group represents** as a distinct field
from the group's description — the grouping decision made explicit, unanswerable by
restating an observation. Each group SHALL carry a role and a category drawn from the
shipped vocabulary (see "The vocabulary ships as data"); the scanner MAY pre-suggest a
category only where near-certain, and the agent confirms or overrides.

The agent's groups SHALL NOT be constrained to correspond to detected sets: split, merge,
and explicit path grouping exist because they do not.

#### Scenario: Each group states what a member represents

- **WHEN** the agent submits its operations
- **THEN** every resulting group SHALL carry what one member represents, distinct from the group's description

#### Scenario: A categorical slot is split by value mapping

- **GIVEN** a detected set whose slot takes values the agent recognises as two different substrates
- **WHEN** the agent submits a split of that set by a value mapping
- **THEN** the body SHALL resolve two groups whose memberships are computed from the mapping

#### Scenario: A pre-suggested category is the agent's to override

- **GIVEN** a set the scanner pre-suggested as variant calls
- **WHEN** the agent determines the files are something else
- **THEN** it SHALL be able to submit the group under a different category

### Requirement: The persisted profile's shape is a published contract

The stored `data_profile_result` record's type SHALL be declared in the package's
contracts surface, alongside the profile's run literal, and SHALL be importable without
importing the ledger module. It covers the dataset classification, the groups with their
slots and annotations, the dimensions with their observations, the partition accounting,
the operations recipe, the input signature, and the coverage-era legacy fields.

The contract SHALL state that compatibility is optionality: there is no parse at the read
boundary, so a field added later is absent from older rows and a consumer SHALL render
such a row rather than reject it. The contract SHALL carry the legacy `kinds`/`axes`
fields as optional-on-read for the same reason.

#### Scenario: A consumer interprets a stored profile without the ledger

- **WHEN** a consumer imports the persisted profile's type
- **THEN** it SHALL obtain it from the contracts surface
- **AND** SHALL NOT need the module that reads or writes the ledger row

#### Scenario: The ledger and the contract do not diverge

- **WHEN** the ledger module names the persisted profile's type
- **THEN** it SHALL be the same declaration the contracts surface publishes

### Requirement: The profiler's output is bounded by the menu, not by file count

The submission schema SHALL bound every array the agent authors: the operation list is
bounded by the menu's own bound, and member annotations carry a maximum length. The
governing invariant SHALL be that no field an agent authors grows with the number of input
files or entities — enumeration is the scan's job, membership is resolution's job, and the
agent authors judgement.

The bound is the enforcement, not the prompt: an over-long submission SHALL be a schema
error the agent corrects, never a silent truncation.

#### Scenario: An over-long output is refused, not truncated

- **WHEN** the agent submits more operations or annotations than the schema permits
- **THEN** `submit_profile` SHALL reject the input as schema-invalid
- **AND** the agent SHALL be able to retry within the bound

#### Scenario: A large tree yields a small submission

- **GIVEN** an analysis of thousands of input files forming a handful of detected sets
- **WHEN** the agent submits its profile
- **THEN** the submission SHALL carry a handful of operations rather than per-file records

### Requirement: Every kept file belongs to exactly one group

Resolution SHALL enforce a partition over the kept files: every file the scan did not
quarantine lands in exactly one group. Operations whose memberships overlap SHALL be a
resolution error returned for repair, not resolved by precedence. Files no operation
claims survive the repair round SHALL be swept into a visible `unclassified` group —
membership is exhaustive by construction, and the sweep is reported, never silent.

Past the last repair round there is no agent left to return an overlap to. A file still
claimed by more than one operation SHALL then be removed from EVERY claimant and swept
into `unclassified`, and the count and a bounded sample of such files SHALL be recorded in
the accounting and in the monitoring event. It SHALL NOT be awarded to one claimant by
precedence, and SHALL NOT be counted twice. The partition therefore holds at every round,
whatever the submission: no kept file is claimed by two groups, and none is left out.

The accounting SHALL be derived, never declared: kept equals the sum over groups
including `unclassified`; quarantined files are accounted separately with their reasons.
When the scan's walk stopped at its file ceiling, the accounting SHALL say so — every
figure it carries is then a figure over part of the tree.

The partition is what makes downstream consumption sound: a planner reading groups can
trust that the groups are the dataset, an index built from groups reaches every kept
file's group, and "how much did the profile cover" stops being a question — it is a
census.

#### Scenario: Overlapping operations are a repair, not a precedence

- **WHEN** two submitted operations claim the same file
- **THEN** resolution SHALL fail with an error naming the overlap
- **AND** the body SHALL return it to the agent for the repair round

#### Scenario: A still-contested file on the last round is swept, not awarded

- **GIVEN** a repaired submission whose operations still claim the same file twice
- **WHEN** resolution completes
- **THEN** that file SHALL belong to `unclassified` and to neither claimant
- **AND** the accounting SHALL report how many files were contested, with example paths

#### Scenario: Unclaimed residue sweeps visibly

- **GIVEN** a repaired submission that still claims none of a handful of files
- **WHEN** resolution completes
- **THEN** those files SHALL form the `unclassified` group, visible in the profile and its accounting

#### Scenario: The accounting sums

- **WHEN** a profile completes
- **THEN** the kept-file count SHALL equal the sum of all group counts including `unclassified`
- **AND** the quarantined count SHALL be reported separately

### Requirement: Dimensions carry corroborating observations, never bare claims

A dimension SHALL NOT exist without at least one observation, and an observation SHALL
NOT exist without evidence. Observation kinds:

- **Slot observation** — bound to a scanner slot; cardinality and values are computed,
  not asserted. Slot bindings SHALL be the **only** way a group links to a dimension:
  there is no freehand "group varies by X" field, so a per-subject dimension attached to
  a group whose template has no such slot is unwritable. The binding SHALL be persisted
  in terms that outlive the scan that made it — the addressed set's template plus the
  slot's position within it — so it can be re-resolved and its numbers recomputed against
  a later scan (see the data-profile-rerun spec).
- **Column observation** — names the file and column the agent read; dataset-scoped by
  construction.
- **Document observation** — cites the metadata document or mapping file.

Cross-source identity overlap SHALL be recorded only as a performed measurement —
`checked: { matched, of }` — and the field SHALL be absent when no check was performed. A
boolean claim of no-overlap is unrepresentable, because it asserts an exhaustive check
that never happened. Two slots the SCAN itself linked as one identity SHALL NOT be
compared this way: the scan already matched them member by member and counted the
disagreements, while their recorded values differ textually wherever affix recovery
stripped literal text from one side. Comparing them would persist a claim of total
disjointness over a one-to-one correspondence. The scan's own link and its mismatch count
SHALL be carried on the observation instead, and `checked` SHALL stay absent.

There SHALL be no single canonical cardinality. Observations that disagree — metadata
describing one count, files existing for another — both stand, and the reconciliation
note carries the delta; renderers show the numbers side by side.

Naming a slot SHALL NOT itself promote a dimension: technical single-set slots stay on
the set, and the dataset-level dimension list is reserved for biological or cross-set
variation. A value constant across the dataset is not a dimension; it belongs in the
identity fields. Dimensions MAY declare a `nests under` relation, evidenced by path
structure or a mapping file.

#### Scenario: A dimension without evidence is unsubmittable

- **WHEN** the agent submits a dimension carrying no observation
- **THEN** `submit_profile` SHALL reject the submission as schema-invalid

#### Scenario: Disagreement is carried, not resolved

- **GIVEN** a metadata sheet describing more subjects than files exist for
- **WHEN** the agent records both observations
- **THEN** the profile SHALL carry both numbers and a reconciliation note with the delta
- **AND** SHALL NOT carry a single resolved subject count

#### Scenario: A scanner-linked pair is not measured as if it were two sources

- **GIVEN** a set whose directory slot and stem slot the scan linked as one identity
- **WHEN** a dimension observes both
- **THEN** the profile SHALL carry the scan's link and its mismatch count
- **AND** SHALL NOT carry a `checked` measurement over their recorded value sets

#### Scenario: An unchecked overlap is absent, not false

- **GIVEN** two observations of the same dimension whose value overlap was never measured
- **WHEN** the profile is persisted
- **THEN** the `checked` field SHALL be absent
- **AND** SHALL NOT read as a claim that the sources disagree or agree

#### Scenario: A group links to a dimension only through a slot

- **WHEN** the agent attributes per-subject variation to a group
- **THEN** the link SHALL be a binding to one of that group's slots
- **AND** a group with no such slot SHALL be unlinkable to that dimension

### Requirement: The vocabulary ships as data with the package

The vocabulary SHALL ship as data in the package, versioned with the harness: the group
roles and categories, the dimension categories with their anti-overlap notes and
per-category default treatment (split-worthy vs dimension-only, governed by the substrate
test), and the probe list. Prompt assembly and submit validation SHALL consume the same shipped data, so
the vocabulary the agent is shown and the vocabulary the validator enforces cannot
diverge. Hosts SHALL NOT extend the vocabulary.

Category enums SHALL be closed with an `other` escape carrying a free label, so a dataset
outside the catalogue is representable without diluting the catalogue. A dimension's scope
is derived from its category and is never the agent's to assert — except under `other`,
which is by definition outside the catalogue and has nothing to derive from: there the
agent MAY declare the scope, defaulting to technical. Each completed profile SHALL emit one
structured log event carrying the monitoring counters — `other` usage, unclassified size,
contested files, probe not-founds, repair rounds — because those counters are how the
catalogue's fit is measured against real use. **Every** completed profile emits one,
including a profile that completed over an empty manifest or a wholly quarantined tree: a
completion nobody counted is a completion the monitoring cannot see.

#### Scenario: An unknown category is refused

- **WHEN** the agent submits a group whose category is not in the shipped vocabulary and not `other`
- **THEN** `submit_profile` SHALL reject the submission as schema-invalid

#### Scenario: Prompt and validator read one source

- **WHEN** the profiler prompt renders the category catalogue
- **THEN** it SHALL render from the same shipped data the submit validation enforces

#### Scenario: A profile emits its monitoring event

- **WHEN** a profile completes
- **THEN** one structured log event SHALL carry the `other`-usage, unclassified, contested, probe-not-found, and repair-round counters
- **AND** it SHALL be emitted for a profile that completed with nothing to group as well

### Requirement: The rendered orientation leads with structure, not prose

The orientation rendered from the profile SHALL put the file census in its header —
kept-file count, group count, unclassified count, quarantined count, and whether the scan
covered the whole tree — where no clamp can remove it. Section order SHALL be identity,
census, groups, dimensions, the individually annotated members, experimental design, then
caveats.

**Every** group SHALL render, one line each: its name, its member count, its format
census, its category, and what one member represents. A group SHALL be elided only when
one line apiece already exceeds the whole budget, and the count of groups that did not fit
SHALL then be stated outright. The rendering SHALL NOT carry a fixed cap on how many groups
it will show: the submission schema already bounds what an agent may author, so a cap here
would discard resolved structure to make room for prose about it.

Each group whose members vary SHALL be followed by a compact line naming its slots — where
each slot sits, its token class, how many distinct values it takes, and those values inline
while the slot is categorical enough for them to mean something. Slots are how an execution
agent addresses an individual file, so they ride with the group rather than being left to a
follow-up tool call.

Dimensions SHALL render one line each with their observation cardinalities side by side and
any nesting relation. The individually annotated members SHALL render as notable files —
path and annotation — on a bounded count that states the true total.

Prose SHALL render last and SHALL be the only thing a clamp may cut. Caveats SHALL be
capped per item and as a share of the whole rendering. Structured lines are reserved
first — header, groups with their slots, dimensions, notable files — and the design note
and caveats take whatever budget remains.

The section budgets SHALL compose rather than stack: sections are fitted in order against
the budget that remains, a structured entry is dropped whole rather than cut mid-line, and
whatever the budget removed SHALL be marked. A rendering that silently lost a section reads
as a profile that never had one.

#### Scenario: The census survives the clamp

- **GIVEN** an orientation rendering clamped to its budget
- **WHEN** a consumer reads it
- **THEN** the census line SHALL be present regardless of what the clamp removed

#### Scenario: Prose cannot crowd out structure

- **GIVEN** a profile with many groups, a long design note, and long caveats
- **WHEN** the orientation renders
- **THEN** every group SHALL render on its own line, each followed by its slots
- **AND** the caveats SHALL be capped per item and in total share
- **AND** the design note and the caveats SHALL be the only sections a clamp cut

#### Scenario: Slots ride with the group they belong to

- **GIVEN** a group whose members vary at a directory slot and a filename slot
- **WHEN** the orientation renders
- **THEN** the line after that group SHALL name both slots with their token classes and distinct counts
- **AND** a categorical slot's values SHALL appear inline

#### Scenario: What the budget removed is marked

- **GIVEN** a profile with more structure and prose than the budget holds
- **WHEN** the orientation renders
- **THEN** no rendered line SHALL be cut mid-word by the budget
- **AND** the rendering SHALL carry a marker saying something was removed
- **AND** an elided group tail SHALL state how many groups did not fit

### Requirement: The profile run carries the farm-extension seam

The deps bag of the profiler MUST carry the farm-extension seam when the
embedder binds one. The always-on substrate then attaches `link_packages`,
per the harness-sandbox-agents requirement. Thus the profiler links a reader
that the farm does not hold yet. An unbound seam keeps the current shape: no
link tool, and no error.

#### Scenario: The profiler links a reader before the first plan

- **GIVEN** a new analysis whose farm holds no packages, and a bound farm-extension seam
- **WHEN** the profiler meets an input that its scripts cannot read
- **THEN** it links the reader with `link_packages`, and the profile continues

#### Scenario: An unbound seam changes nothing

- **GIVEN** an embedder that binds no farm-extension seam
- **WHEN** the profile runs
- **THEN** the profiler has no `link_packages`, and the composition does not throw

### Requirement: The profile trigger and the profile run give their outcome as a Result

`runDataProfile` MUST return `ResultAsync<void, DataProfileStartError>`. `DataProfileStartError` MUST have two
variants:

- `refused`, with the `reason` and the `suspend` flag of the host.
- `start_failed`, with the `cause` of the failed start.

If `authorize` gives an `err`, `runDataProfile` MUST set the claimed row to `failed`, as the gate requirement
describes. Then it MUST give the `refused` variant. If the start of the workflow fails, `runDataProfile` MUST set the
claimed row to `failed` with a bounded reason. Then it MUST give the `start_failed` variant. It MUST NOT reject for
either variant.

If the promise of `authorize` rejects, that is a defect of the host. `runDataProfile` MUST set the claimed row to
`failed`, and the rejection MUST pass through with no change.

`triggerDataProfile` MUST return `ResultAsync<DataProfileTriggerResult, DbError>`. Each outcome of
`DataProfileTriggerResult` MUST be an `ok` value, and that includes `"failed"`. A failed ledger read, a failed claim,
or a failed empty-set stamp MUST be the `err`. The trigger MUST NOT wait for the dispatch after a claim. The dispatch
settles its own row. Thus a refusal or a failed start after a claim shows on the ledger only.

#### Scenario: A refused run gives the refusal after it fails the row

- **GIVEN** a profile row that `tryRetryDataProfile` claimed, and a `RunAuthorizer` whose `authorize` gives an `err` with the reason `"no_funds"` and `suspend: false`
- **WHEN** the caller calls `runDataProfile`
- **THEN** it gives an `err` of the variant `refused` with the reason `"no_funds"` and `suspend: false`
- **AND** the profile row is `failed` with the reason `"no_funds"`

#### Scenario: A failed start gives the cause after it fails the row

- **GIVEN** a profile row that `tryRetryDataProfile` claimed, and a DBOS runtime that does not start the workflow
- **WHEN** the caller calls `runDataProfile`
- **THEN** it gives an `err` of the variant `start_failed`
- **AND** the profile row is `failed`

#### Scenario: A ledger fault of the trigger is an err

- **GIVEN** a ledger connection whose read fails
- **WHEN** the caller calls `triggerDataProfile`
- **THEN** it gives an `err` with the `DbError` of the read, and not the outcome `"failed"`

#### Scenario: A refusal after a claim of the trigger shows on the ledger

- **GIVEN** a seeded `pending` profile row, and a `RunAuthorizer` whose `authorize` gives an `err`
- **WHEN** the caller calls `triggerDataProfile`
- **THEN** it gives `ok("started")`
- **AND** the profile row then reaches `failed` with the reason of the host

### Requirement: The data profiler delivers its result through submit_profile

The body MUST run the `data-profiler` sandbox agent with a `submit_profile` tool. The agent's profiling result MUST arrive only through that tool. The body MUST NOT parse result JSON from the message text of the agent.

The submission MUST carry menu operations, group annotations, and dimensions with their observations. Operations MUST address top-level menu identifiers only. Declared counts MUST NOT exist, because the resolution computes each count.

#### Scenario: Membership is computed, not declared

- **WHEN** the agent submits a `use` of a detected set
- **THEN** the resolution computes the membership and the count of the group
- **AND** the submission schema carries no count field

### Requirement: submit_profile checks one submission and does not end the run

`submit_profile` MUST resolve one submission against the scan. A submission that resolves with no error and leaves no kept file unclaimed MUST be accepted. Otherwise the tool MUST give back the resolution errors. A repair is a full resubmit. The tool keeps no count of submissions, and it does not end the run.

#### Scenario: A failed resolution gets its errors

- **WHEN** a submission fails resolution
- **THEN** the tool gives back the errors, and the agent can submit a full replacement

### Requirement: The workflow resolves the last submission

After the run, the body MUST take the last accepted submission. With no accepted submission, it MUST resolve the last submission as final: a contested file sweeps. With no submission after the salvage request, the body MUST fail the profile and revoke the run authorization.

The agent and its salvage request MUST also have the shared `report` tool. A `report` call ends the run. With no accepted submission, the body MUST fail the profile with the reason of the report, and MUST NOT resolve a submission.

#### Scenario: The final sweep after the run

- **GIVEN** a run whose last submission still has an overlap
- **WHEN** the run ends
- **THEN** the body resolves that submission as final, and a contested file sweeps

#### Scenario: Agent never submits

- **WHEN** the run and its salvage request end with no submission
- **THEN** the body fails the profile with an error and revokes the run authorization

#### Scenario: The agent reports a problem

- **WHEN** the agent calls `report` and no submission is accepted
- **THEN** the body fails the profile with the reason of the report and revokes the run authorization
- **AND** the body records no profile

### Requirement: A wholly quarantined tree needs no agent

A tree that the scan kept nothing of MUST NOT reach the agent. The body MUST complete on the census that it already holds: zero groups, with the full quarantine accounting and its reasons.

#### Scenario: A wholly quarantined tree

- **GIVEN** staged inputs that the scan quarantines in full
- **THEN** the body completes the profile with no groups and the full quarantine accounting, and it starts no sandbox and calls no model
- **AND** `inspect_data_profile` serves its structure scope as available

### Requirement: The profile trigger starts its workflow through the run launcher

`triggerDataProfile` and `runDataProfile` MUST start the profile workflow through the `RunLauncher` of their deps, and never through `DBOS.startWorkflow`. A tool call of a chat turn runs in a step of the turn workflow, and DBOS refuses a workflow start inside a step. The launcher enqueues the workflow inside a workflow, and starts it elsewhere. The id of the profile workflow does not change.

#### Scenario: A tool call of a turn starts the profile

- **GIVEN** a profile row that a claim moved to `running`
- **WHEN** a step of a workflow calls `runDataProfile`
- **THEN** the profile workflow starts, the call gives `ok`, and the row stays `running`

### Requirement: The profile trigger authorizes the profile through a gate

`triggerDataProfile` and `runDataProfile` MUST authorize the profile run through
`RunAuthorizer.authorize` before they start the workflow. `authorize` is a gate
(see the `host-hooks` capability). It gives a refusal as an `err` value, and it
never throws. If `authorize` gives an `err`, the trigger MUST NOT start the
workflow. The trigger MUST set the claimed profile row to `failed`, with the reason
of the host as the failure reason. Thus the row does not stay `running`.

For each value of `suspend`, the trigger MUST NOT mark the analysis. No work
exists yet, thus the refusal does not pause (see the `work-pause` capability).

#### Scenario: A refused authorization starts no profile workflow

- **GIVEN** a `RunAuthorizer` whose `authorize` gives an `err` with `suspend: false`
- **WHEN** `triggerDataProfile` claims the profile row
- **THEN** no data-profile workflow starts, and the profile row reaches `failed` with the reason of the host
- **AND** the analysis status does not change

#### Scenario: A refused authorization with a suspension fails the row

- **GIVEN** a `RunAuthorizer` whose `authorize` gives an `err` with `suspend: true`
- **WHEN** `triggerDataProfile` claims the profile row
- **THEN** no data-profile workflow starts, and the profile row reaches `failed` with the reason of the host
- **AND** the analysis status does not change

### Requirement: The profile pauses in place

The data-profile body MUST pause for each cause of the `work-pause` capability that a model request of the profiler gives. During the pause, the profile row MUST stay `running`, and after the resume, the body MUST send the request again.

A refused spawn with the suspend flag MUST pause the lease workflow of the profile, under the work of the profile. The `acquire` of the body MUST continue to wait, and the profile row MUST stay `running`.

The body MUST NOT mark the analysis for a pause, and it MUST NOT revoke the run authorization for a pause. A failure
with no cause of a pause takes the failure path of the profile.

#### Scenario: A suspend error from the profiler model pauses the profile

- **GIVEN** a model request of the profiler agent that fails with a provider error of kind `suspend` and the reason `"budget_exceeded"`
- **WHEN** the body gets the error
- **THEN** the body waits in `paused` with the cause `host` and the reason `"budget_exceeded"`
- **AND** the profile row stays `running`, and the workflow stays active

#### Scenario: A refused spawn with a suspension pauses the profile

- **GIVEN** a `resolveSandboxLabels` hook that gives an `err` with `suspend: true`
- **WHEN** the body acquires the lease of the profile
- **THEN** no sandbox starts, and the lease workflow waits in `paused` under the profile with the reason of the host
- **AND** the `acquire` of the body waits, and the profile row stays `running`

#### Scenario: A failure without a suspension fails the profile

- **GIVEN** a `resolveSandboxLabels` hook that gives an `err` with `suspend: false`
- **WHEN** the body acquires the lease of the profile
- **THEN** no sandbox starts, `acquire` gives `refused`, and the profile row reaches `failed` with the reason of the host
- **AND** no pause starts

### Requirement: A host stops the profile

The harness MUST export `stopDataProfile(deps, analysisId, workflowId)` and `DATA_PROFILE_STOPPED`, the error text `"Data profiling was stopped"`. The stop MUST end the profile workflow when it runs and when it waits in a pause. It MUST cancel the workflow, delete the rows of its pauses, and fail the profile row with the error `DATA_PROFILE_STOPPED`. The write MUST change only a `running` row. The stop MUST send the settled notice only when the write changed the row.

#### Scenario: A stop ends a paused profile

- **GIVEN** a profile whose spawn waits in `paused`
- **WHEN** a host stops the profile
- **THEN** the status of the profile workflow is `CANCELLED`
- **AND** the profile row is `failed` with the error `DATA_PROFILE_STOPPED`
- **AND** no row of a pause of the profile is left, and the active work of the analysis is empty
- **AND** the body revokes the run authorization with the reason `data-profile-stopped`

#### Scenario: A profile that settled first keeps its status

- **GIVEN** a profile row that is `completed`
- **WHEN** `stopDataProfile` runs for its workflow
- **THEN** the profile row stays `completed`, and no settled notice goes out

### Requirement: The body passes the cancel of a stop through

The body MUST pass the cancel of its workflow through its failure path, and it MUST NOT write the profile row for the cancel. The revoke of the run authorization and the teardown of the sandbox MUST stay in the body, which runs them on its way out, because only the body holds the run session. A retry of the profile can start from the `failed` row.

#### Scenario: A stopped profile can start again

- **GIVEN** a profile that a host stopped
- **WHEN** the embedder retries the profile
- **THEN** the retry claims the `failed` row, and a new profile workflow starts

### Requirement: The trigger records the person of a profile

`cortex_analysis_state` MUST carry a nullable `data_profile_user_id`, the person of the latest profile attempt. Each claim of a profile MUST set it to null in its claim update. After `RunAuthorizer.authorize` gives the run session, the dispatch MUST write the `identity.user` of that session to the column. The write MUST come before the start of the workflow.

The write MUST change only a row that is `running`. A clear of the profile MUST set the user to null. The completion of an analysis with no input files MUST also set the user to null. A failed write of the user MUST go to the log, and the profile MUST continue with a null user. A refused authorization MUST leave a null user. A versioned migration MUST add the column, and a row that the migration finds MUST keep a null value.

#### Scenario: A started profile names its person

- **GIVEN** a run authorizer that gives a run session with the `identity.user` `u1`
- **WHEN** the trigger claims and starts the profile of an analysis
- **THEN** the profile row holds `data_profile_user_id` `u1`

#### Scenario: A clear of the profile clears its person

- **GIVEN** a completed profile of `u1`
- **WHEN** the host clears the profile
- **THEN** the profile row holds a null `data_profile_user_id`

#### Scenario: A new claim clears the earlier person

- **GIVEN** a completed profile of `u1`
- **WHEN** a rerun claims the profile, and the authorization refuses it
- **THEN** the profile row holds a null `data_profile_user_id`
