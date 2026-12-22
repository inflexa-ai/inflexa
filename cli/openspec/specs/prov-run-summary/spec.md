# prov-run-summary Specification

## Purpose
The records of one run in the stored provenance document of an analysis: `inflexa prov run`, the two routes that serve it, and the projection in `src/modules/prov/run_summary.ts`.

## Requirements

### Requirement: A run summary holds the records of one run

The provenance module SHALL project the stored document of an analysis to one run. The summary
SHALL hold the run, its approval, its agents and models, its steps, the commands and the file
tools of each step, the files that they read, and the files that they wrote.

The inputs of the run SHALL be the files that the run read and that it did not write. A file that an
activity outside the run wrote SHALL be an input, also when it is in the folder `runs/{runId}/`. A file
with no recorded writer SHALL be an input only when it is outside that folder. The order of
the commands and of the file tools has no meaning, because the document holds no time for them.

The summary SHALL NOT hold an activity of a different run, also when that run read an output of this
run, and it SHALL NOT hold a value that a later run can change. An input can be an output of an earlier
run.

A step with a record and no completion has no recorded edge to its run. The summary SHALL hold it, with no
status, and each text format SHALL show it as `[not settled]`.

#### Scenario: A later run reads an output

- **GIVEN** a run `r1` that wrote `out1.csv`, and a later run `r2` that read `out1.csv` and wrote `out2.csv`
- **WHEN** the summary of `r1` is made
- **THEN** it holds the records of `r1` and `out1.csv`, and it holds no step, command, model, or file of `r2`

#### Scenario: A step did not settle

- **GIVEN** a run whose step recorded a command and no completion
- **WHEN** the summary of the run is made
- **THEN** it holds the step with no status, and the command

#### Scenario: A command names a script that none of its reads holds

- **WHEN** a command of the run has an unresolved script path, and no recorded read of that command has the path
- **THEN** the summary names the path as an attribution gap of that command, in each format

#### Scenario: The run reads its own files

- **GIVEN** a run whose second step read an output of the first step, and a cache file of the first step that has no recorded writer
- **WHEN** the summary of the run is made
- **THEN** the inputs of the run hold neither file

#### Scenario: The chat agent edited an output during the run

- **GIVEN** a run whose first step wrote a file, a chat write of new content to the same path, and a second step that read the new content
- **WHEN** the summary of the run is made
- **THEN** the inputs of the run hold the new content, and the outputs hold the first content

### Requirement: A text of a run cannot act on the terminal

Each text of the command SHALL leave out each control character and each format character of a
recorded string, the name of the analysis included. A line break or a tab in a recorded string SHALL become a space. The JSON SHALL keep
each string as it is recorded.

#### Scenario: A file name holds an escape sequence

- **WHEN** a run wrote a file whose name holds an escape sequence, and the summary is a text
- **THEN** the text holds no escape character

### Requirement: A reference names one run

A run reference SHALL resolve to an exact run id or run QName first, and then to a unique prefix or
suffix of a run id. A reference that matches more than one run SHALL fail with the candidates. A
reference that matches no run SHALL fail with the recorded runs.

#### Scenario: An abbreviation is ambiguous

- **GIVEN** the runs `abcd1111` and `abcd2222`
- **WHEN** the reference is `abcd`
- **THEN** the lookup fails, and the error names both run ids

#### Scenario: An unknown run

- **GIVEN** the runs `abcd1111` and `abcd2222`
- **WHEN** the reference is `zzzz`
- **THEN** the lookup fails, and the error names the recorded runs

### Requirement: The local server and the command show the runs

`GET {A}/provenance/runs` SHALL list the recorded runs, by start time. A run with no recorded start
time SHALL come first. An analysis with no
provenance SHALL give an empty list. `GET {A}/provenance/runs/:runId` SHALL give the summary in
`format`, one of `tree` (default), `json`, `dot`, or `mermaid`. Both routes SHALL flush the recorder
first.

The cli SHALL register `inflexa prov run <analysis> [runId]` with the option `--format`, as a client
of those routes, with the agent policy `auto` and the safe flag `format`. With no `runId` it SHALL
list the runs, as text or as `json`, and it SHALL refuse a graph format. The text SHALL leave out a
value that the run does not have, for example the status of a run in progress.

#### Scenario: No run is given

- **WHEN** `inflexa prov run my-analysis` runs for an analysis with recorded runs
- **THEN** it prints the id, the start time, and the status of each run that has one

#### Scenario: A run and a format are given

- **WHEN** `inflexa prov run my-analysis <runId> --format json` runs
- **THEN** it prints the summary of that run as JSON

#### Scenario: A graph format with no run

- **WHEN** `inflexa prov run my-analysis --format dot` runs
- **THEN** it exits with an error, and it does not ask the server for the runs
