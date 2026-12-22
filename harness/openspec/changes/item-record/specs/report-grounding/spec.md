# Spec Delta

## MODIFIED Requirements

### Requirement: A reference is one canonical shape

The harness MUST define one `Reference` object, and every evidentiary block MUST
carry it. A reference MUST carry a `kind` of `artifact-value`, `artifact-table`,
`artifact-file`, `derivation`, or `citation`. An artifact reference MUST pin `path`
and `hash`, and it can carry a `run` and a `snapshot`. It can carry a `unit` and a
`format`. The reference MUST reuse the coordinates that the harness already keys on,
the run id `cortex_runs.run_id` and the path and the hash of an item of the analysis. The
`path` MUST be analysis-relative, because an item of an analysis keys on that path,
and the path already holds the run segment of a run output.

The `run` MUST be optional. A staged input file under `data/inputs/` has no run that
produced it. Thus a mandatory `run` prevents a binding to an input file.

#### Scenario: A staged input artifact binds without a run

- **WHEN** a reference names an input file that no run produced, with a `path` and a `hash` but no `run`
- **THEN** the grounding contract accepts the reference shape

An `artifact-value` reference MUST address one value with a `locator`. An
`artifact-table` and an `artifact-file` reference MUST pin the whole file, and they
MUST carry no `locator`. A `figure` binds to an `artifact-file`, because an image has
no per-cell address.

#### Scenario: A complete artifact-value reference validates

- **WHEN** a reference carries `kind: "artifact-value"`, a `run`, a `path`, a `hash`, and a `locator`
- **THEN** the grounding contract accepts the reference shape

#### Scenario: A reference without a hash is rejected

- **WHEN** an artifact reference carries a `run` and a `path` but no `hash`
- **THEN** validation rejects the reference, because the hash is the identity under immutability

#### Scenario: A whole-file reference with a locator is rejected

- **WHEN** an `artifact-file` reference carries a `locator`
- **THEN** validation rejects the reference, because a whole-file pin addresses no cell

#### Scenario: A figure resolves through a whole-file pin

- **WHEN** a `figure` binds to an `artifact-file` whose path and hash match the snapshot
- **THEN** resolution returns the pinned file
