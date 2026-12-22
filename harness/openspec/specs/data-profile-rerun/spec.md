# data-profile-rerun Specification

## Purpose

Define re-profiling — recomputing an analysis's data profile after its input set
changes (new files appended) — and clearance — removing the profile when the input
set empties, so consumers return honestly to "not profiled". Re-profiling is driven
by an atomic `completed → running` claim on the `data_profile_status` ledger so
concurrent re-profile triggers dedup: only one CAS UPDATE wins and starts a workflow.
Every claim into `running` also requires a non-empty seeded input set, so a running
profile always names the inputs it is profiling. The prior `data_profile_result` is
deliberately preserved during the re-profile so the API can keep serving the last
profile while the new one runs. The result snapshot records what was profiled as a
kept-files `inputSignature` and when (`profiledAt`). The signature is an audit record:
nothing in the harness compares it against the current inputs. The embedder that changes
the input set invokes the re-profile, and `inspect_data_profile` reports a profile as stale
only from the ledger row — a re-profile in flight, or a failed attempt, over a preserved
result.

## Requirements

### Requirement: A running profile always names a non-empty seeded input set

Every ledger transition into `'running'` SHALL claim a row only when `seed_input_count` is
greater than zero. This applies to `tryStartDataProfile`, `tryRerunDataProfile`, and
`tryRetryDataProfile` alike.
The predicate SHALL live in the CAS `UPDATE ... WHERE` clause, so that "a `running` row records the
input set it is profiling" is an invariant of the ledger rather than a property of any one caller's
read-then-write sequence. A NULL seed and a seed of `0` SHALL be treated identically as
"unseeded".

A caller MAY additionally pre-read the seed column to produce a precise operator message, but such a
pre-read SHALL NOT be the enforcement: between a pre-read and a claim, `clearDataProfile` can null the
seed of any non-`running` row, so a claim guarded only by a pre-read can create a `running` row with
no recorded input set.

#### Scenario: A NULL seed refuses the start claim

- **WHEN** `tryStartDataProfile(querier, analysisId)` is called for a row whose `data_profile_status` is `'pending'` and whose `seed_input_count` is NULL
- **THEN** it SHALL resolve to `ok(false)`
- **AND** `data_profile_status` SHALL remain `'pending'`

#### Scenario: A seed of zero files refuses the start claim

- **WHEN** `tryStartDataProfile(querier, analysisId)` is called for a row whose `seed_input_count` is `0`
- **THEN** it SHALL resolve to `ok(false)`
- **AND** the row SHALL be untouched

#### Scenario: A clear racing a claim cannot produce a seedless running row

- **WHEN** `clearDataProfile` nulls a row's status and seed after a caller's seed pre-read observed a non-empty seed, and that caller then invokes `tryStartDataProfile`
- **THEN** the claim SHALL resolve to `ok(false)`
- **AND** no row SHALL exist with `data_profile_status = 'running'` and a NULL or zero `seed_input_count`

#### Scenario: The rerun and retry claims carry the same conjunct

- **WHEN** `tryRerunDataProfile` is called for a `'completed'` row, or `tryRetryDataProfile` for a `'failed'` row, and in either case `seed_input_count` is NULL or `0`
- **THEN** the claim SHALL resolve to `ok(false)` and the row SHALL be untouched

### Requirement: The trigger rejects an unseeded analysis before dispatch

`triggerDataProfile` MUST return `"failed"` without a claim when `inputSummary.count` is greater
than zero and the seed is NULL or empty. The trigger MUST log the rejection with the analysis id.
When `inputSummary.count` is zero and the seed names at least one file, the trigger MUST also return
`"failed"` without a claim. The caller and the ledger diverge in that case. This pre-read is the
source of the operator-facing reason. The CAS conjuncts of the claims and of the empty-set
completion are the enforcement.

#### Scenario: An unseeded analysis is refused before any claim

- **WHEN** `triggerDataProfile` runs with an `inputSummary` whose `count` is not zero, for an analysis whose `seed_input_count` is NULL
- **THEN** it MUST return `"failed"`
- **AND** the ledger row MUST be untouched (no transition to `'running'` is attempted)

#### Scenario: An analysis seeded with an empty set is refused

- **WHEN** `triggerDataProfile` runs with an `inputSummary` whose `count` is not zero, for an analysis whose `seed_input_count` is `0`
- **THEN** it MUST return `"failed"` and the ledger row MUST be untouched

#### Scenario: An empty input set against a seed that names files is refused

- **WHEN** `triggerDataProfile` runs with an `inputSummary` whose `count` is zero for an analysis whose `seed_input_count` is greater than zero
- **THEN** it MUST return `"failed"` and the ledger row MUST be untouched

### Requirement: Atomic completed → running re-profile transition

`tryRerunDataProfile(querier, analysisId)` SHALL atomically transition `data_profile_status` from
`'completed'` to `'running'` with a single `UPDATE ... WHERE data_profile_status = 'completed' AND
seed_input_count > 0`. It SHALL set
`data_profile_started_at` to the current timestamp and clear `data_profile_error` and
`data_profile_completed_at`. It SHALL NOT clear `data_profile_result` — the prior profile is preserved
so the API can serve it during the re-profile. It SHALL resolve to `ok(true)` when the CAS won and
`ok(false)` when it lost or the row was unseeded; neither losing the race nor an unseeded row is an
error, both stay in the ok channel.

#### Scenario: Completed profile transitions to running

- **WHEN** `tryRerunDataProfile(querier, analysisId)` is called for an analysis with `data_profile_status = 'completed'` and a `seed_input_count` greater than zero
- **THEN** it SHALL resolve to `ok(true)`
- **AND** `data_profile_status` SHALL be `'running'`
- **AND** `data_profile_started_at` SHALL be updated
- **AND** `data_profile_error` and `data_profile_completed_at` SHALL be NULL
- **AND** `data_profile_result` SHALL retain its prior value

#### Scenario: Race condition — two concurrent re-profile triggers

- **WHEN** two callers invoke `tryRerunDataProfile()` concurrently for the same analysis
- **THEN** exactly one SHALL resolve to `ok(true)`
- **AND** the other SHALL resolve to `ok(false)`

#### Scenario: Non-completed status is a no-op

- **WHEN** `tryRerunDataProfile(querier, analysisId)` is called for an analysis with `data_profile_status = 'running'`
- **THEN** it SHALL resolve to `ok(false)`
- **AND** the status SHALL remain `'running'`

### Requirement: Profile clearance when the input set empties

`clearDataProfile(querier, analysisId)` SHALL null the profile ledger columns
(`data_profile_status`, `data_profile_error`, `data_profile_started_at`,
`data_profile_completed_at`, `data_profile_result`, `seed_input_count`) with a
single UPDATE guarded by `data_profile_status IS DISTINCT FROM 'running'` — a live
workflow's completion write would resurrect half-cleared state, so a running profile
is never cleared and the caller re-evaluates parity after that run completes. It
SHALL resolve to `ok(true)` when a row was cleared and `ok(false)` when nothing was
(the profile is running, or no analysis-state row exists) — skipping stays in the ok
channel, not the error channel. `data_profile_status` SHALL be nullable: a NULL
status means "no profile", and `loadDataProfileStatus` SHALL return `null` for it —
deliberately indistinguishable from the analysis-state row never having existed, so
consumers have exactly one "not profiled" state.

A NULL-status row SHALL be claimable by the start transition — `tryStartDataProfile` claims the
startable states (`'pending'` or NULL) into `running` — because the seed upsert's conflict branch
deliberately never rewrites profile status, so without this claim an analysis whose inputs return
after a clear could never be profiled again by any path. That claim SHALL nonetheless remain subject
to the seed conjunct: because `clearDataProfile` nulls the seed alongside the status, a cleared row
becomes claimable only once a later seed upsert has repopulated `seed_input_count`.

#### Scenario: Clearing a completed profile

- **WHEN** `clearDataProfile(querier, analysisId)` is called for an analysis with `data_profile_status = 'completed'`
- **THEN** it resolves to `ok(true)`
- **AND** all six profile columns SHALL be NULL
- **AND** `loadDataProfileStatus` SHALL subsequently resolve to `null`

#### Scenario: A running profile is never cleared

- **WHEN** `clearDataProfile(querier, analysisId)` is called while `data_profile_status = 'running'`
- **THEN** it resolves to `ok(false)`
- **AND** every profile column SHALL retain its prior value

#### Scenario: Clearing without an analysis-state row

- **WHEN** `clearDataProfile(querier, analysisId)` is called for an analysis with no `cortex_analysis_state` row
- **THEN** it resolves to `ok(false)`

#### Scenario: A cleared row is not claimable until it is reseeded

- **WHEN** `tryStartDataProfile` is called for a row `clearDataProfile` just nulled, before any seed upsert has run
- **THEN** it SHALL resolve to `ok(false)` (the status is claimable, the seed is not)

#### Scenario: A cleared-then-reseeded row is claimable

- **WHEN** a seed upsert repopulates `seed_input_count` on a NULL-status row and `tryStartDataProfile` is then called
- **THEN** it SHALL resolve to `ok(true)` and `data_profile_status` SHALL be `'running'`

### Requirement: A profile that covered little of its input set is not reported as fresh

The result snapshot SHALL carry the partition accounting — kept files, per-group counts,
the `unclassified` count, and the quarantined count — and `inspect_data_profile` SHALL
surface it.

Under the partition (see the data-profile-init spec) a profile cannot silently cover
little: every kept file is in a group, and what the old coverage figure measured survives
as the size of `unclassified`. A large `unclassified` group is a visible fact about the
profile, not a hidden shortfall.

The `unclassified` size SHALL NOT by itself drive an automatic re-profile. Some input
sets legitimately resist classification, and a predicate that re-triggered on it would
re-profile them on every parity check.

#### Scenario: The accounting is readable

- **GIVEN** a completed profile whose resolution swept files into `unclassified`
- **WHEN** a consumer reads the profile
- **THEN** it SHALL be able to establish the kept, per-group, unclassified, and quarantined figures from the snapshot

#### Scenario: A large unclassified group does not loop

- **GIVEN** a completed profile with a large `unclassified` group and an unchanged input set
- **WHEN** an agent calls `inspect_data_profile`
- **THEN** it SHALL receive `state: "ready"`, and no re-profile SHALL start, because only an input mutation invokes one

### Requirement: Structurally familiar new files are absorbed without a model

The stored items SHALL name their members by scanner template, by the position and the values of a slot, or by path, never by an id of one scan. A variation that shows in a file name SHALL be stored the same way.

The profile workflow SHALL replay the stored items against a fresh scan before it starts an agent. A file that fits a stored template joins its group, and the facts are computed again, with no sandbox and no model. When the replay covers each kept file, the profile completes there. The notes and the overview stay as they are, and the values of each variation are computed again. When files remain, the agent gets the stored items and only the new files.

The rest of an earlier profile SHALL be stored by path up to a bound. A stored file of the rest is not new: it goes into the rest again. A file of the rest past the bound counts as new, thus the agent gets it again.

When a template, a slot, or a stored path no longer resolves, the profile SHALL run again in full. It SHALL NOT complete with a part of the earlier items.

#### Scenario: Template-matching files absorb deterministically

- **GIVEN** a completed profile whose group covers a per-sample template
- **WHEN** files for additional samples that match that template are staged
- **THEN** the replay adds them to the group, computes the counts and the signature again, and completes without a model call

#### Scenario: A new member keeps the notes of its group

- **GIVEN** a group with a note, and one of its files with its own note
- **WHEN** a new file joins the group
- **THEN** the note of the group and the note of the file stay

#### Scenario: An unchanged tree costs no model call, residue included

- **GIVEN** a completed profile that left some files in the rest, within its bound
- **WHEN** the profile runs again over the same tree
- **THEN** it completes without a model call, and the same files are in the rest

#### Scenario: A variation keeps its slot after a scan that reorders the sets

- **GIVEN** a completed profile whose variation shows in a slot of one set
- **WHEN** files are staged that make another set come first
- **THEN** the variation names the same slot of the same template, with values of the new scan

#### Scenario: Novel structure wakes the agent over the delta

- **GIVEN** a completed profile and new files that match no stored item
- **WHEN** the profile runs again
- **THEN** the agent gets the stored notes and the new files, and it does not write the stored notes again from nothing

#### Scenario: A stranded recipe falls back loudly

- **GIVEN** stored items whose templates no longer resolve against the fresh scan
- **WHEN** the profile runs
- **THEN** it profiles the tree in full, and the log names what did not resolve

#### Scenario: A step that resolves to no group strands rather than deleting it

- **GIVEN** a stored item whose files are all deleted
- **WHEN** the profile runs
- **THEN** it does not complete by the replay alone

### Requirement: Re-profiling is invoked by the embedder, never derived on read

A re-profile SHALL be invoked by the party that changed the analysis's input set, at the
moment it changes. No harness read path SHALL decide, from a stored profile and a stored
seed, that a profile needs re-running.

The harness holds no current input set. The managed service holds `seed_input_count` —
a count it wrote itself at the last seed — so comparing it against a profile derived from
that same seed can only detect a disagreement between two of its own writes, never a
divergence from the authority that owns the files. The CLI holds the live tree but reaches
it only when a chat opens, which is not when the tree changed. Both, however, are present
at the mutation: the managed service enqueues its reprofile job inside the input-mutation
transaction, and the CLI emits an in-process input event on the same edge.

A read path MAY report what the ledger row states — an attempt in flight over a preserved
prior result, or a failed attempt over one. It SHALL NOT infer, from the row, a fact about
files it cannot see.

#### Scenario: A completed row whose seed names unprofiled files is not re-triggered

- **GIVEN** a `completed` profile row whose `seed_input_count` counts files the stored result never covered
- **WHEN** any harness read path reads that row
- **THEN** it SHALL report the profile as current
- **AND** no re-profile SHALL be triggered by the read

#### Scenario: The mutation edge is what re-profiles

- **WHEN** an embedder adds or removes an analysis input
- **THEN** the embedder SHALL invoke the re-profile on that edge, rather than relying on a later read to notice

### Requirement: The result snapshot records the profiled input set

The `data_profile_result` JSONB stored by `completeDataProfile` SHALL carry, in addition
to the resolved profile (see the data-profile-init spec):

- `inputSignature: { count: number; digest: string }` — the record of *which* files a
  profile covered and *whether the same bytes* were profiled. The embedder computes it
  with `computeInputSignature` over its manifest, and the trigger carries it in
  `inputSummary.signature`; the body persists it verbatim. `count` is the number of
  **kept** staged inputs; `digest` is a stable hash over the kept inputs' identities and
  their per-file size and mtime, computed in a canonical order so the value depends on
  the set and not on enumeration order.
- `profiledAt: string` — ISO 8601 timestamp of profile completion

The signature SHALL digest **kept files only**. Quarantined junk and partial-download
artifacts SHALL NOT change it: a temp file is not part of what was profiled. A change to
the quarantine rules themselves changes the signature the next profile records, which is
the correct consequence — the definition of "kept" changed.

The signature is an **audit record**, not a decision input. Nothing in the harness compares it
against a current input set, because no harness read path holds one; re-profiling is invoked at
the mutation instead. It is written because it is the only durable answer to "which files did this
profile cover?", it costs one hash over a manifest already in hand, and its absence would be
unrecoverable after the fact — whereas a reader can be added back at any time.

The retired per-file comparands (`inputFileIds`, `inputFiles`) SHALL NOT be declared by
the record type, and a current profile body SHALL NOT write them. A snapshot written
before the signature existed is still served: unknown keys on such a row are ignored on
read, and the absence of `inputSignature` is neither an error nor a reason to re-profile.

The signature deliberately excludes the content hash: it is computed from the staged manifest,
which carries size and mtime, and reading every input in full to record a stronger value would
cost the whole dataset at every profile completion for a field nothing compares.

#### Scenario: Initial profile stores the input signature

- **WHEN** the data-profile body completes for an analysis whose `inputSummary.signature` the embedder computed over 3 kept staged input files
- **THEN** `data_profile_result.inputSignature.count` SHALL be 3
- **AND** `data_profile_result.inputSignature.digest` SHALL be a stable hash over those inputs' identities, sizes, and mtimes
- **AND** `data_profile_result.profiledAt` SHALL be an ISO 8601 timestamp near the completion time

#### Scenario: Junk churn does not change the signature

- **GIVEN** two staged input sets that differ only by a partial-download temp file
- **WHEN** the signature is computed over each
- **THEN** the two digests and the two counts SHALL be equal

#### Scenario: The signature is order-independent

- **GIVEN** two enumerations of the same kept input set differing only in order
- **WHEN** the signature is computed over each
- **THEN** the two digests SHALL be equal

#### Scenario: A re-profile replaces the recorded signature

- **WHEN** the body completes again after the input set changed
- **THEN** `data_profile_result.inputSignature` SHALL describe the set the new run covered
- **AND** `data_profile_result.profiledAt` SHALL be updated to the new completion time

#### Scenario: A pre-signature snapshot is still served

- **GIVEN** a snapshot written before `inputSignature` existed, carrying `inputFileIds`
- **WHEN** a consumer reads the row
- **THEN** the row SHALL deserialize with the unknown key ignored
- **AND** the absence of `inputSignature` SHALL NOT be an error, and SHALL NOT trigger a re-profile

### Requirement: An analysis with no input files completes without a workflow

`completeEmptyDataProfile(querier, analysisId)` MUST stamp a row `'completed'` with a single
UPDATE. The guard MUST be `data_profile_status IS DISTINCT FROM 'running' AND
(seed_input_count IS NULL OR seed_input_count = 0)`. The write MUST
set `data_profile_started_at` and `data_profile_completed_at` to one timestamp, because no
workflow ran. The write MUST set `data_profile_error`, `data_profile_result`, and
`data_profile_workflow_id` to NULL. The write MUST set `seed_input_count` to `0`, so that
the completed row names the set that it covers.

The operation MUST resolve to `ok(true)` when it stamped the row. It MUST resolve to `ok(false)`
when the guard refused the row: no such analysis, a live run, or a seed that names files. A
refusal stays in the ok channel.

The seed predicate is the negation of the claim conjunct. Thus a claim into `running` and an
empty-set completion can never both win on one row. A seed upsert that lands between a caller's
pre-read and the stamp is never hidden behind a finished profile.

A `completed` row whose seed is `0` MUST NOT be claimable by `tryRerunDataProfile`. A later seed
upsert that names files makes the row claimable. Then the rerun claim MUST take it as any
completed row.

#### Scenario: A never-profiled row with no seed completes at once

- **WHEN** `completeEmptyDataProfile(querier, analysisId)` is called for a row whose `data_profile_status` is NULL and whose `seed_input_count` is NULL
- **THEN** it MUST resolve to `ok(true)`
- **AND** `data_profile_status` MUST be `'completed'`
- **AND** `data_profile_result` and `data_profile_workflow_id` MUST be NULL
- **AND** `seed_input_count` MUST be `0`
- **AND** `data_profile_started_at` MUST equal `data_profile_completed_at`

#### Scenario: A prior profile whose files are gone is replaced

- **WHEN** `completeEmptyDataProfile` is called for a `'completed'` row with a stored `data_profile_result` and a seed of `0`
- **THEN** it MUST resolve to `ok(true)` and `data_profile_result` MUST be NULL

#### Scenario: A live run is never stamped

- **WHEN** `completeEmptyDataProfile` is called while `data_profile_status = 'running'`
- **THEN** it MUST resolve to `ok(false)` and every profile column MUST keep its prior value

#### Scenario: A seed that names files refuses the stamp

- **WHEN** `completeEmptyDataProfile` is called for a row whose `seed_input_count` is greater than zero
- **THEN** it MUST resolve to `ok(false)` and the row MUST be untouched

#### Scenario: A completed-empty row is claimable for a rerun after a reseed

- **WHEN** a seed upsert names files on a `'completed'` row whose seed was `0`, and `tryRerunDataProfile` is then called
- **THEN** it MUST resolve to `ok(true)` and `data_profile_status` MUST be `'running'`

### Requirement: The trigger completes an analysis with no input files at once

When `inputSummary.count` is zero and the seed is NULL or `0`, `triggerDataProfile` MUST call
`completeEmptyDataProfile`. When the stamp landed, the trigger MUST return `"completed"`. The
trigger MUST attempt no claim into `'running'`, and it MUST start no workflow. When the stamp
refused the row and the row is `'running'`, the trigger MUST return `"already_running"`. In every
other refusal the trigger MUST return `"failed"` and log the rejection with the analysis id.

`DataProfileTriggerResult` MUST carry the member `"completed"`.

#### Scenario: A never-profiled analysis with no inputs is completed

- **WHEN** `triggerDataProfile` runs with an `inputSummary` whose `count` is zero for an analysis whose `seed_input_count` is NULL
- **THEN** it MUST return `"completed"`
- **AND** `data_profile_status` MUST be `'completed'` with a NULL `data_profile_result` and a seed of `0`
- **AND** no workflow MUST be started

#### Scenario: An analysis seeded with an empty set is completed

- **WHEN** `triggerDataProfile` runs with an `inputSummary` whose `count` is zero for an analysis whose `seed_input_count` is `0`
- **THEN** it MUST return `"completed"` and `data_profile_status` MUST be `'completed'`

#### Scenario: An empty input set against a live run reports the run

- **WHEN** `triggerDataProfile` runs with an `inputSummary` whose `count` is zero while `data_profile_status = 'running'` and the seed names no file
- **THEN** it MUST return `"already_running"` and the row MUST be untouched

#### Scenario: An empty input set for a missing analysis row fails

- **WHEN** `triggerDataProfile` runs with an `inputSummary` whose `count` is zero for an analysis with no `cortex_analysis_state` row
- **THEN** it MUST return `"failed"`
