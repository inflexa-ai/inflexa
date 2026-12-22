## ADDED Requirements

### Requirement: The snapshot names the steps of the runs
The pin MUST store the name of each step of each run of the analysis, from the plan of the run, by the id of the run and the id of the step. A run with no plan, and a stored plan that names no step, give no name and no error. The pin MUST store the names also when the composition binds no workspace root. A failed read of a plan MUST fail the pin. A snapshot with no names MUST stay readable.

#### Scenario: A run with a plan
- **WHEN** a session pins an analysis whose run has a step `T1S1` with the name `Differential expression`
- **THEN** the snapshot gives that name for the step of that run

#### Scenario: A run with no plan
- **WHEN** a session pins an analysis whose run has no plan
- **THEN** the pin lands, and it holds no name for the steps of that run
