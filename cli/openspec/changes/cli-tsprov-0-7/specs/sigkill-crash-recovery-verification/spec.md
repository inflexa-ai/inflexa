## MODIFIED Requirements

### Requirement: PROV comparison enforces prov-kernel SPEC permitted differences without hiding divergences
The suite MUST compare each recovered run's stored SQLite PROV-JSON document against the uninterrupted baseline using the idempotency and canonicalization rules of `prov-kernel/SPEC.md`. Only the explicitly permitted differences MAY be normalized, and each normalized value MUST be validated for format before normalization.

#### Scenario: Permitted differences are validated and normalized
- **WHEN** comparing two PROV-JSON documents produced under the same `analysisId` and `runId`
- **THEN** the comparator validates and normalizes random lifecycle action ids (`inflexa:action-*`), `+00:00` ISO-8601 formal timestamps on lifecycle actions, runs, steps, and anonymous lifecycle relations (`prov:time`), wall-clock `inflexa:durationMs` typed integers as canonical decimal text on runs and steps, and anonymous blank-node relation ids (`_:idN`, keyed by canonical normalized record content after timestamp and action-id normalization)

#### Scenario: A duration as a JSON number fails validation
- **WHEN** the `inflexa:durationMs` of a run or a step has a JSON number as its `$`
- **THEN** the comparator reports a spec violation, because the current serializer writes each number as text

#### Scenario: Command and call activities with formal times fail validation
- **WHEN** a `inflexa:cmd-*` or `inflexa:call-*` activity carries `prov:startTime` or `prov:endTime`
- **THEN** the comparator reports a spec violation rather than normalizing the timestamp away

#### Scenario: Real divergences are reported with exact diffs
- **WHEN** a recovered run has missing or extra QNames, differing attribute values, or differing command `inflexa:durationMs`
- **THEN** the comparator sets QName-set equality or canonical byte equality to `false` and lists the exact missing QNames, extra QNames, and differing records

#### Scenario: Signature and hash-chain integrity is reported independently
- **WHEN** `verifyAnalysisIntegrity` returns a non-valid status on a recovered run whose PROV-JSON document otherwise matches the baseline
- **THEN** the suite preserves QName-set and canonical byte equality results, reports `integrityValid = false` with the failure detail, and treats the trial as diverged

#### Scenario: Insertion-order drift is tracked separately from canonical byte equality
- **WHEN** a recovered run has identical canonical PROV-JSON bytes to the baseline but different section or record insertion order
- **THEN** the comparator reports canonical byte equality as `true` and raw-order normalized byte equality as `false`
