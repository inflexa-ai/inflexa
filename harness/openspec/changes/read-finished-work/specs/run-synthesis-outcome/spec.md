# Spec Delta

## MODIFIED Requirements

### Requirement: A read gives the synthesis record of a run as the flat part

The harness MUST give a read of the synthesis record of a run. The read takes the read access of the host, a session of the analysis, and the run id. It MUST read `runs/<runId>/synthesis.json` of the own tree of the session through the port of the host, and it MUST read at most 1 MiB of the file. It MUST validate the text with the stored synthesis schema.

A read that fails, or that the host refuses, MUST give the failure as a value, thus a caller can read again. For a valid record, the read MUST give the flat `data-run-synthesis` part. That part MUST be equal to the part that the synthesis sink writes to the run stream for the same record.

The read MUST give `null` in these cases, and it MUST NOT throw:

- the run id can escape the run tree
- the file is absent
- the file holds more than 1 MiB
- the text is not JSON, or the JSON fails the stored synthesis schema

The read MUST NOT read the run row. The run row stays the authority on whether a synthesis exists, thus a caller decides from the recorded outcome if it reads the record. The report snapshot pin MUST read its records with the same path and the same bound, and it MUST take a failure as a failure of the pin. The run workflow MUST read the record again after a failure. When each read fails, the run MUST complete with a warning, with no synthesis part in its stream and no fold into the memory. The root barrel of the package MUST export the read.

#### Scenario: A produced record gives the stream part

- **GIVEN** a run whose synthesis wrote a valid `synthesis.json`
- **WHEN** a caller reads the record of that run
- **THEN** it gets the part that the run stream carries for that synthesis, with `type` `data-run-synthesis` and `id` `synthesis-<runId>`
- **AND** each finding of the part has its references

#### Scenario: A record that left the disk

- **GIVEN** a run whose `synthesis.json` is only in the storage of the host
- **WHEN** a caller reads the record of that run
- **THEN** it gets the part of that record

#### Scenario: A storage that does not answer

- **GIVEN** a host whose storage does not answer
- **WHEN** a caller reads the record of a run
- **THEN** it gets the failure, and not `null`

#### Scenario: A run whose storage does not answer at first

- **GIVEN** a run that produced a synthesis, and a host whose first read of the record fails
- **WHEN** the run ends
- **THEN** the stream holds the synthesis part, and the memory gets the synthesis

#### Scenario: A run whose storage never answers

- **GIVEN** a run that produced a synthesis, and a host whose reads of the record all fail
- **WHEN** the run ends
- **THEN** the run is completed, and a warning names the run

#### Scenario: No record on disk

- **GIVEN** a run with no `synthesis.json`
- **WHEN** a caller reads the record of that run
- **THEN** it gets `null`

#### Scenario: A record that fails the schema

- **GIVEN** a `synthesis.json` whose findings have no `references`
- **WHEN** a caller reads the record of that run
- **THEN** it gets `null`

#### Scenario: A record over the cap

- **GIVEN** a `synthesis.json` that holds more than 1 MiB
- **WHEN** a caller reads the record of that run
- **THEN** it gets `null`
