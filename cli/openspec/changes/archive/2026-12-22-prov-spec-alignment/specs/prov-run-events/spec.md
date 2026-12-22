## MODIFIED Requirements

### Requirement: Replay-idempotent recording

Recording SHALL be replay-idempotent: re-emitting an execution-level event (as DBOS
workflow re-execution does on recovery) MUST NOT structurally duplicate PROV
records — after `unified()`, the document SHALL contain one record set per
deterministic identifier (elements AND relations) regardless of how many times the
same event was recorded. Additionally, a conflicting single-valued attribute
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
