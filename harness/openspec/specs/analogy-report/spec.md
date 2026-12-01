# analogy-report Specification

## Purpose
The analogy agent, which the conversation agent starts with `start_agent`, finds structural analogies for an open scientific problem. Its `analogical-reasoner` sub-agent extracts the problem, finds cited solutions from other fields, and gives the report through a submit tool.

## Requirements

### Requirement: The reasoner records its report in parts

The reasoner MUST declare `record_problem`, `record_analogy`, and `report` from its first request. `record_problem` checks the extraction of the problem and the planned analogies. `record_analogy` checks one analogy against the analogy part of `AnalogyReportSchema`. A rejected call gives back the issues. `report` records the reason of an extraction failure. The wrapper MUST NOT parse the final text of the reasoner, and it MUST NOT make a conversion call. The run MUST end when the problem and each planned analogy have an accepted record.

#### Scenario: An invalid report gets its issues

- **WHEN** the reasoner records an analogy that fails the schema
- **THEN** the call gives back the issues, and the reasoner can record it again

#### Scenario: The last record of each part ends the run

- **GIVEN** a problem record that plans one analogy
- **WHEN** the reasoner records that analogy
- **THEN** the run ends, and no further request goes to the model

### Requirement: The last accepted report is the result

When the run ends, the wrapper MUST assemble the report from the last accepted problem record and the last accepted record of each analogy title. The analogies MUST keep the planned order. A planned analogy with no record MUST arrive with `coverage: "not_loaded"` and no solutions. With no accepted problem record, the wrapper MUST give the `extraction-failed` envelope with the reason of the first blocker. A report wins over a blocker. A run that a content filter stopped, with no report and no blocker, MUST give a message that names the filter.

#### Scenario: A report after a blocker wins

- **GIVEN** a run that records a blocker and then the problem and its analogies
- **WHEN** the analogy agent returns
- **THEN** the result is the report

#### Scenario: A blocker gives the extraction-failed envelope

- **GIVEN** a run that records only a blocker
- **WHEN** the analogy agent returns
- **THEN** the result is the `extraction-failed` envelope, and its message is the reason of the blocker

#### Scenario: A planned analogy with no record

- **GIVEN** a problem record that plans two analogies, and a record of the first one only
- **WHEN** the analogy agent returns
- **THEN** the report holds the first analogy, and the second one with `coverage: "not_loaded"` and no solutions

### Requirement: A reasoner run with no outcome gets one salvage request

When the run ends with no report and no blocker, and it was not aborted, the wrapper MUST send one salvage request. Only `record_problem`, `record_analogy`, and `report` can run in it. When the salvage also gives no outcome, or the loop throws, the wrapper MUST give the `extraction-failed` envelope.

#### Scenario: No outcome after the salvage

- **GIVEN** a reasoner that records no outcome in the run or in the salvage
- **WHEN** the analogy agent returns
- **THEN** the result is the `extraction-failed` envelope, and no conversion call runs

### Requirement: The agent gives the analogy report in its reply

The conversation prompt and the description of `start_agent` MUST tell the agent that the analogy block shows the report. Thus the reply MUST NOT copy the full report.

For a report, the reply names the analogies that matter by their `analogyTitle`. It says why they matter for the data of the analysis. It ends with one question about which analogy to pursue. For an `extraction-failed` envelope, the reply gives the message of the error and asks the user to narrow the problem.

#### Scenario: The prompt and the tool description send the report to the reply

- **WHEN** the conversation agent is built
- **THEN** its system prompt and the description of `start_agent` say that the analogy block shows the report
- **AND** they tell the agent to give a summary and one question in its reply, not the full report

### Requirement: The tool emits the analogy report as a durable part

A call of `start_agent` with the role analogy MUST give one `data-analogy-report` part after the reasoner returns: from the conversation agent when the reasoner runs in the call, and as the part 0 of the background call when an analogy instance reasons. The part carries the id of the tool call and the full result of the tool: the report, or the `extraction-failed` envelope. The tool MUST give the same result to the model. The display storage keeps the part, and a reload gives the same part, field for field. A replay of the turn MUST NOT give a second part.

#### Scenario: A report arrives as a part and as the tool result

- **WHEN** the analogy agent reports a report
- **THEN** the turn emits one `data-analogy-report` part whose id is the id of the tool call and whose report equals the tool result
- **AND** the model gets the same report as the tool result

#### Scenario: An extraction failure arrives as a part

- **WHEN** the analogy agent reports the `extraction-failed` envelope
- **THEN** the turn emits one `data-analogy-report` part that carries that envelope

#### Scenario: A reload gives the stored part

- **GIVEN** a stored turn with a `data-analogy-report` part
- **WHEN** the transcript is reloaded
- **THEN** the read gives the same part, field for field
