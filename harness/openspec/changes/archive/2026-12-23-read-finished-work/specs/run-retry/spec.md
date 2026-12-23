# Spec Delta

## ADDED Requirements

### Requirement: A summary is read where the host keeps it

Each reader of the summary of a step MUST read it through the port of the host, because the folder of a step can leave the disk after its run. A read that fails MUST fail the durable step of the reader, which runs again.

#### Scenario: A retry whose reused step left the disk

- **GIVEN** a retry run that reuses `s1` from `r-1`, and the folder of `s1` only in the storage of the host
- **WHEN** a step that depends on `s1` starts
- **THEN** its seed holds the summary of `s1`

#### Scenario: A storage that does not answer at first

- **GIVEN** a host whose first read of a summary fails, and whose second read answers
- **WHEN** a step that depends on that summary starts
- **THEN** its seed holds the summary

### Requirement: A completed step with no summary is named

A completed step whose summary is in no place MUST be an error in the log, with the run and the step. The seed of each step that depends on it MUST name it, MUST say that its summary is missing, and MUST give its work folder and its files. The steps-ended item of the run agent MUST name each such step.

#### Scenario: The seed names the dependency

- **GIVEN** a completed step `s1` with the file `de.csv` and no summary in any place
- **WHEN** a step that depends on `s1` starts
- **THEN** its seed names `s1`, says that its summary is missing, and gives the path of `de.csv`
- **AND** the log holds an error with the id of `s1`

#### Scenario: The run agent gets the missing summary

- **GIVEN** a run whose completed steps are `s1` with a summary and `s2` with none
- **WHEN** the steps end
- **THEN** the steps-ended item says that `s2` completed with no summary
