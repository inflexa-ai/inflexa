# Spec Delta

## MODIFIED Requirements

### Requirement: An absent exclusion source stops the negatives file

When a source of step 3 is absent from the reference store, the step MUST write the exclusion audit with the sources that it has. It MUST NOT write `negatives.csv`, and it MUST name the absent source in its summary. The `annotation_free` label MUST mean that these four exclusion sources were applied: the mouse phenotypes, the human phenotypes, the safety events, and the viability calls. The viability calls count only when `exclude_lethal` is on. The `tested_clean` definition also needs the IMPC completeness file. A definition whose source is absent gets no set, and the other definition still runs.

Two sources outside step 3 have their own rule. Without the STRING alias table the step MUST compute no network metrics and write no negatives file. Without the homology reports each mouse-only symbol MUST get the status `unresolved`. The planner prompt MUST state that a bounded reference census is not evidence of absence. Thus the planner confirms with its tool before it reports a source as absent.

#### Scenario: The HPO table is absent

- **WHEN** the step finds no HPO gene-to-phenotype table in the reference store
- **THEN** it writes `positives_resolved.csv`, `universe_metrics.csv`, and `exclusion_audit.csv` with three sources
- **AND** it writes no `negatives.csv`, and its summary names the HPO table

#### Scenario: The mouse screens are absent and the lethal rule is off

- **WHEN** the step finds no IMPC phenotyping release, and the request sets `exclude_lethal` to off
- **THEN** it writes the `annotation_free` set from the mouse phenotype dataset, the HPO table, and the safety events
- **AND** it writes no `tested_clean` set, and its summary names the absent release

#### Scenario: The STRING alias table is absent

- **WHEN** the step finds the network but no alias table
- **THEN** it computes no network metrics, it writes no negatives file, and its summary names the absent table

#### Scenario: The planner sees the sources absent

- **WHEN** the planner reads a request for matched negatives, and the reference census shows no phenotype annotation source
- **THEN** the planner can `ask` with a question that names the absent sources by what they are

### Requirement: The two definitions are explicit

A run that makes a matched negative gene set MUST make the set of the definition that the request names. If the request names no definition, the planner MUST ask with `ask`, or the step MUST make both sets, each with its own diagnostics. A run MUST NOT make one set with a silent choice of the definition. A tier MUST NOT be filled from the other tier. A shortfall in the pool is a reported count.

#### Scenario: The request names a definition

- **WHEN** a request asks for `tested_clean` negatives
- **THEN** the run writes one negatives file with the `tested_clean` and `tested_clean_het` tiers, and one balance report

#### Scenario: The request names no definition and the planner asks

- **WHEN** the planner reads a request for matched negatives that names no definition
- **THEN** the planner can `ask` with a question that names the two definitions, and the conversation agent relays the question

#### Scenario: The request names no definition and the plan proceeds

- **WHEN** a step briefing names no definition
- **THEN** the step makes both sets, with a `definition` column in the negatives file and a balance report per definition

#### Scenario: A short tier stays short

- **WHEN** the `tested_clean` pool holds fewer candidates than the quota of a cell
- **THEN** the step reports the shortfall, and it does not fill the tier from `annotation_free`
