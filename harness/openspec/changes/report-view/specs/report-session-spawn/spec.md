## ADDED Requirements

### Requirement: One tool of the conversation agent starts a report session

The conversation agent MUST offer the tool `start_report_session`. The tool MUST run the spawn operation with the thread id of the call scope as the parent. The tool MUST NOT accept a parent id as input.

The input MUST carry the structured brief: the title, the objective, the audience, the findings, the exclusions, and the open questions, as the brief contract gives them. The brief holds intent only, and no item names a path, a dataset, or a format. The findings MUST be the findings that the person named, in order of strength, and they MUST be empty when the person named none. The input MUST also carry the optional override of the thin-delta advice.

A call whose scope carries no thread id MUST refuse as typed data in the ok channel. A spawn refusal MUST pass through as typed data, and the arm names the reason. A store fault MUST return as typed data with a short detail. A success MUST return the thread id and the title of the child. The tool MUST NOT throw for a degraded condition.

#### Scenario: The tool starts a session

- **WHEN** the agent calls `start_report_session` with a brief, on a live conversation that holds turns
- **THEN** the result carries the thread id and the title of the brief, and the thread listing holds the child

#### Scenario: A scope without a thread id refuses

- **WHEN** the tool runs with a scope that carries no thread id
- **THEN** the result is typed data that names the missing thread id, and no thread is written

#### Scenario: A spawn refusal passes through

- **WHEN** the agent calls the tool from a report thread
- **THEN** the result carries the `parent_not_a_conversation` arm, and no thread is written

## REMOVED Requirements

### Requirement: One eyes rule serves the spawn and the tool that runs it
**Reason**: A session needs no browser.
**Migration**: None.

### Requirement: The spawn refuses a composition with no eyes
**Reason**: A session needs no browser, thus each composition can record a version.
**Migration**: Remove the `no_browser` arm from each reader of the spawn result.

### Requirement: The conversation agent starts a report session through one tool
**Reason**: A part of it no longer holds. The requirement "One tool of the conversation agent starts a report session" takes its place.
**Migration**: Refer to the new requirement.
