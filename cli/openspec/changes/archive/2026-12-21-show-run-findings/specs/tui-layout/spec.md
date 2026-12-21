## ADDED Requirements

### Requirement: Findings of the selected run

The run detail MUST show the high-confidence findings of the selected run and the citations of each finding. It MUST omit findings of other confidence levels. A source step present in the run MUST open in the existing step inspector, with its normal file actions. Limitations MUST start closed and open on request. The pane MUST list a bounded number of limitations and of citations of one finding, and MUST count the rest.

#### Scenario: Produced findings give their evidence

- **GIVEN** a selected run with high-, medium-, and low-confidence findings, citations, and limitations
- **WHEN** the person opens the run detail
- **THEN** the pane shows the high-confidence findings with their citations and source steps, omits the other findings, and hides the limitations until the person opens them

#### Scenario: Read the source step with the keyboard

- **GIVEN** a terminal at a narrow or wide width and a run in the runs list with a finding from a completed step
- **WHEN** the person opens the run, uses `f` to cycle findings and `s` to open the selected finding's source step
- **THEN** keyboard focus stays in the run detail, the existing step inspector shows the source and its files, and Esc returns focus to the runs list and then to its opener

#### Scenario: A long list stays bounded

- **GIVEN** a finding or a synthesis with more citations or limitations than the bound
- **WHEN** the person opens the limitations
- **THEN** the pane lists the rows up to the bound and the count of the rows that it leaves out

#### Scenario: The source step is unavailable

- **GIVEN** a finding whose recorded step is absent from the run detail
- **WHEN** the pane shows the finding
- **THEN** it shows the recorded step ID without a source action

#### Scenario: A different run replaces the result

- **GIVEN** a synthesis read for one run is still in progress
- **WHEN** the person opens another run and the previous read finishes later
- **THEN** only the result for the currently selected run can appear

### Requirement: Distinct run findings states

The run detail MUST distinguish a pending result, a read in progress, an empty result, skipped synthesis, failed synthesis, and a failure to read the result. A read failure MUST offer a retry for the current run. The design gallery MUST show the produced, loading, empty, skipped, synthesis failure, and read failure states with local fixtures.

#### Scenario: A pending run reaches its result

- **GIVEN** the selected run is active
- **WHEN** the run reaches a terminal state while the detail stays open
- **THEN** the pane changes from pending to loading and displays the result of that read

#### Scenario: The run has no high-confidence result

- **WHEN** a terminal run has no recorded outcome after a delayed recheck, or its result has no high-confidence findings
- **THEN** the pane says that there are no findings or no high-confidence findings, respectively

#### Scenario: The synthesis outcome arrives after the run becomes terminal

- **GIVEN** the first read of a terminal run gives no recorded outcome
- **WHEN** a later read within the recheck window gives a produced outcome
- **THEN** the pane shows the produced findings, and the first missing outcome does not display an empty result

#### Scenario: The run skips synthesis or synthesis fails

- **WHEN** the recorded outcome is a skip or a synthesis failure
- **THEN** the pane displays the corresponding state with the reason when available

#### Scenario: The result cannot be read

- **WHEN** the read fails, the server does not answer before the read deadline, or the server records a produced result with no readable synthesis
- **THEN** the pane reports the read failure and the retry action reads the same run again
