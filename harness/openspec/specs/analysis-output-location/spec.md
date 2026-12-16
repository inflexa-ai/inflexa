# analysis-output-location Specification

## Purpose
Defines where the outputs of an analysis go and when that place can change: a
step writes only its step directory, and an analysis keeps the output location
of its creation. The staging of a project excludes each output location (see
the project-staging spec), thus a location that moved would leave old outputs
among the project files.

## Requirements

### Requirement: A step agent writes only its step directory

A step agent SHALL write only under the work directory of its own step, in its sandbox and through the host write tools. The project files, each sibling tree, and each other directory of its own analysis SHALL be read-only to it.

#### Scenario: A step cannot write a different step

- **GIVEN** step `de` of run `r1` in analysis `A`
- **WHEN** its script writes `/A/runs/r1/qc/work/output/x.csv`
- **THEN** the write fails with a read-only file system error

#### Scenario: A step cannot write the project

- **WHEN** step `de` calls `write_file` on `/project/src1/x.csv`
- **THEN** the tool gives `out_of_scope` and writes nothing

### Requirement: The output location of an analysis is fixed at its creation

The embedder SHALL fix the output location of an analysis when it makes the analysis, and the location SHALL NOT change for the life of the analysis. Each artifact of the analysis SHALL go to that location. A default output location of a project SHALL apply only to the analyses that the embedder makes after the default changes.

#### Scenario: A later run writes to the same location

- **GIVEN** an analysis made with the output location `lab-bucket/analyses/A/`
- **WHEN** a run of the analysis completes a month later
- **THEN** its artifacts go to `lab-bucket/analyses/A/`

#### Scenario: A request to move the output location is refused

- **WHEN** a person asks to change the output location of an existing analysis
- **THEN** the embedder refuses the change, and the location stays

#### Scenario: A new project default leaves the existing analyses

- **GIVEN** a project whose default output location is `store-1`, and an analysis `A` made under it
- **WHEN** a person changes the default to `store-2`, and then makes analysis `B`
- **THEN** `B` gets an output location in `store-2`, and `A` keeps its location in `store-1`
