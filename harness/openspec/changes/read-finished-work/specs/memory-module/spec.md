# Spec Delta

## MODIFIED Requirements

### Requirement: Run synthesis folds automatically into analysis memory

Run synthesis is structured for extraction (not shown directly to a person) and MUST carry only `runId`, `findings` (each with `stepId`, `title`, `description`, `verdict`, `confidence`, `confirmation`, `references`, `files`, and `deliverables`), and `limitations` for both plan and ad hoc runs. When `write` receives `{ kind: "run-ended", runId, synthesis }`, the module MUST fold findings and limitations against active entries via one small-model call that only places and links entries and extracts open questions, copy the finding claim, verdict, confidence, confirmation, and `from_run`, `file`, `deliverable`, and `cites` links deterministically by code, enforce deterministic post-rules (duplicate links, confidence-gated supersedes, contested refutes, at most 3 open questions, caveats from all limitations), and deduplicate via `callKey`. On model failure, it MUST still append findings as `new` and limitations as `caveat`.

#### Scenario: Completed run synthesis folds into typed entries

- **GIVEN** a run `R1` with a synthesis that has findings and limitations
- **WHEN** `write` receives `{ kind: "run-ended", runId: "R1", synthesis }`
- **THEN** each finding is stored as a `finding` linked `from_run -> R1`, each limitation as a `caveat`, and up to 3 extracted open questions as `question` entries

#### Scenario: Fold degrades gracefully when the small model fails

- **GIVEN** the small model returns an error or invalid JSON during fold
- **WHEN** `write` receives `{ kind: "run-ended", runId: "R1", synthesis }`
- **THEN** the synthesis findings and limitations are still appended as `new` findings and `caveat` entries and the write succeeds

#### Scenario: Replayed run-ended event does not double-fold

- **GIVEN** run `R1` was already folded with `callKey` `"run-fold:R1"`
- **WHEN** `write` receives `{ kind: "run-ended", runId: "R1", synthesis }` again with the same `callKey`
- **THEN** no duplicate entries are created and the original entry ids are returned
