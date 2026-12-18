# Spec Delta

## MODIFIED Requirements

### Requirement: Replay-idempotent recording

Recording SHALL be replay-idempotent: re-emitting an execution-level event (as DBOS
workflow re-execution does on recovery) MUST NOT structurally duplicate PROV
records — after `unified()`, the document SHALL contain one record set per
deterministic identifier (elements AND relations) regardless of how many times the
same event was recorded. Additionally, a conflicting single-valued formal attribute
MUST NOT prevent persistence: the kernel's `PROV_UNIFY_OPTIONS` (`formalAttributeConflict: "last"`,
`singleValued: ["inflexa:status", "inflexa:durationMs"]`) SHALL govern all `unified()`
and `mergeProvChunks()` invocations on persistence, read, and export paths so a
resumed run or step supersedes its earlier terminal outcome, while `run_started`
enforces first-wins on `prov:startTime` via `occurrenceTime` / `ProvSeenState`.

#### Scenario: Duplicate emission dedups by deterministic identifier

- **WHEN** the same `prov.run_started` and `prov.step_completed` events are emitted twice and the document is flushed and unified
- **THEN** the serialized document contains one run activity, one step activity, and ONE of each relation record — not two

#### Scenario: A formal-time conflict cannot poison the flush

- **WHEN** the document holds two same-QName activity records whose formal times or terminal statuses differ (for example a resumed run or step superseding an earlier terminal outcome)
- **THEN** `PROV_UNIFY_OPTIONS` (`formalAttributeConflict: "last"`, `singleValued: ["inflexa:status", "inflexa:durationMs"]`) unifies and persists cleanly without throwing, keeping the latest terminal status while `run_started` preserves the earliest `prov:startTime`

### Requirement: Execution events flow through the existing recorder and signing path

The provenance recorder SHALL handle execution events exactly as analysis-lifecycle
events: verify the analysis row exists, load or reuse `ProvSeenState` (failing closed
if stored provenance is corrupt or unreadable), strip the bus envelope, apply the
single event in `O(1)` directly against `ProvSeenState` through
`@inflexa-ai/prov-kernel`'s `applyProvEventDelta` (which never mutates `ProvSeenState`
on error), synchronously spool the delta PROV-JSON into `provenance_pending_events`
(evicting cached `ProvSeenState` on SQLite spool failure so the next event rebuilds
from the single-snapshot DB state), and schedule a coalesced async flush into
`provenance_chain`. Events whose `analysisId` has no
analysis row SHALL be dropped. Signing failure SHALL fail the flush without
removing spooled rows — provenance is never degraded to unsigned. A `prov.*` bus
member whose stripped shape has no kernel event counterpart SHALL be a compile-time
error, not a silently dropped record.

#### Scenario: Bus emission lands in the signed column

- **WHEN** `prov.run_started`, `prov.step_completed`, and `prov.file_written` are emitted for a known analysis and the recorder flushes
- **THEN** `provenance_chain` holds signed delta links whose merged PROV-JSON contains the run, step, and file records, and `provenance_pending_events` is drained

#### Scenario: Unknown analysis is dropped silently

- **WHEN** an execution event references an `analysisId` with no analysis row
- **THEN** the recorder ignores the event and no spool row or chain link is written

### Requirement: The recorder maps the report family through the kernel

The recorder MUST send every report member through `toKernelEvent` and
`applyProvEventDelta`, the same path the core family walks. No host-side mapping
branch exists, and the recorder holds no report builders. The kernel arms own the
statements: the typed lifecycle actions, the report entity, the version entity, and
the first-declaration guards (backed by `ProvSeenState`). The existing recorder
guard drops an event whose `analysisId` has no analysis row. If a builder throws,
the recorder MUST NOT unwind into `Bus.emit` and MUST record the failure durably
in `provenance_drops`.

#### Scenario: A report session lands in the signed document

- **WHEN** `prov.session_created` with kind `report` reaches the recorder and the document flushes
- **THEN** the merged `provenance_chain` document holds the `inflexa:Report` entity and the `inflexa:CreateSession` action under a signed chain link

#### Scenario: A version record attaches to its report

- **WHEN** `prov.report_version_recorded` reaches the recorder for a thread with a report entity
- **THEN** the merged document holds an `inflexa:ReportVersion` entity attributed to that report entity

#### Scenario: A double emit stays one record

- **WHEN** two `prov.session_created` events with kind `report` arrive for one thread across separate flushes
- **THEN** the merged document holds one generation edge and one attribution on the report entity

#### Scenario: The whole family compiles through the kernel

- **WHEN** a new `prov.*` member lands without a kernel counterpart
- **THEN** the build fails in the kernel dispatch, for a report member and a core member alike

### Requirement: The provenance kernel is the format authority

The cli SHALL produce every core provenance statement exclusively through
`applyProvEvent` / `applyProvEventDelta` of `@inflexa-ai/prov-kernel`, over a
single document model constructed with `createProvDocumentModel({ digest, mintActionId })`
where `digest` is the cli's historical derivation `Bun.hash(s).toString(36)` and
`mintActionId` is `randomUUIDv7`. The cli SHALL NOT carry its own copy of the QName
derivations, the statement builders, or the unify options.

- **Digest.** The injected digest SHALL remain the historical `Bun.hash(s).toString(36)`
  expression, so every QName the kernel derives stays deterministic and pinned by test
  literals.
- **Opaque user-agent identity (zero email PII).** `currentUserActor()` SHALL derive
  the user actor's `id` exclusively from the Auth0 ID token `sub` claim via
  `currentUserSubject()` hashed as `u-${sha256Hex(sub).slice(0, 16)}` (yielding
  `inflexa:agent-user-u-<16hex>`) and SHALL NOT emit `inflexa:email`. When no
  authenticated session or `sub` claim exists, `currentUserActor()` SHALL return
  `{ kind: "anonymous" }`. The system actor SHALL keep `label: "inflexa cli"`.
  Every newly recorded CLI provenance document SHALL pass `auditProvPhi` with zero
  findings without `--deidentify`. Existing historical signed documents SHALL
  continue to verify unchanged, and `prov export --deidentify` SHALL remain available
  for legacy exports.

#### Scenario: Newly recorded user actor carries an opaque hashed subject and zero email PII

- **GIVEN** an authenticated user whose Auth0 ID token `sub` is `samlp|okta|alice@hospital.org` and email is `alice@hospital.org`
- **WHEN** `currentUserActor()` constructs the actor for a lifecycle or approval event and the document is flushed
- **THEN** the PROV document contains `inflexa:agent-user-u-<16hex>` with no `inflexa:email` attribute and no raw email substring
- **AND** `auditProvPhi` reports zero findings on the document without `--deidentify`

#### Scenario: Unauthenticated or missing sub yields anonymous actor

- **GIVEN** no stored sign-in or an ID token without a `sub` claim
- **WHEN** `currentUserActor()` runs
- **THEN** it returns `{ kind: "anonymous" }`

#### Scenario: The pre-kernel compatibility fixture verifies and rehydrates

- **WHEN** the kernel's `verifyProvenance` and the model's `loadDocument` run against the checked-in fixture generated by the pre-kernel implementation
- **THEN** verification returns `valid` and the document rehydrates without error

#### Scenario: Replaying the fixture's execution events dedupes into it

- **WHEN** the fixture's execution events are re-applied through `applyProvEvent` onto the rehydrated document and it is unified
- **THEN** the document is structurally unchanged (modulo serializer-assigned blank-node numbering): no duplicate entities, agents, or activities, no new anonymous relations, and every QName stable

#### Scenario: Empty args converge instead of corrupting

- **WHEN** a `prov.command_executed` whose `args` is `[]` is re-applied onto a document whose pre-kernel record carries `inflexa:args: ""` and the document is unified
- **THEN** one command activity remains, still carrying the old `""` value — while a fresh kernel-built document from the same event carries no `inflexa:args` attribute

## ADDED Requirements

### Requirement: Synchronous WAL event spooling

Every provenance bus event accepted by `onEvent` MUST be persisted synchronously
into `provenance_pending_events` (on the WAL-mode SQLite connection) before
`onEvent` returns so a `SIGKILL` occurring before asynchronous Ed25519 signing
never drops recorded events. On recorder initialization (`initProvenanceRecording`)
and before every provenance read/verify/export/lineage/run endpoint, any pending
spool rows MUST be drained into signed `provenance_chain` links.

#### Scenario: Events spooled before SIGKILL survive and seal on restart

- **GIVEN** events written into `provenance_pending_events` whose async flush never completed before process termination
- **WHEN** a restarted process drains pending events via `flushProvenanceAsync` or `GET /provenance/verify`
- **THEN** every spooled event is merged, signed, appended to `provenance_chain`, and removed from `provenance_pending_events`

### Requirement: Durable builder-drop ledger

When applying a provenance event throws inside `onEvent`, the recorder MUST NOT
propagate the exception into `Bus.emit`, MUST NOT mutate in-memory `ProvSeenState`,
MUST log a structured error, and MUST synchronously insert a row into
`provenance_drops(id, created_at, event_type, error_message, event_json, analysis_id)`.

#### Scenario: Builder exception records a durable drop without crashing the emitter

- **GIVEN** an event whose builder application throws an error
- **WHEN** the event is emitted on the bus
- **THEN** `Bus.emit` completes without throwing, `provenance_drops` contains a row naming the event type and error message, and `verifyAnalysisIntegrity` reports `incomplete`
