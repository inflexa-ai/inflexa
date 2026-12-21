## REMOVED Requirements

### Requirement: The title of the child
**Reason**: The title held the parent conversation title, which is private to its owner, and a report is shared with each member of the project.
**Migration**: The title of a new child is the title of its brief. An existing title does not change.

## ADDED Requirements

### Requirement: The title of a child is the title of its brief
The spawn MUST set the child title to the title of the brief. The title MUST hold no text of the parent conversation title, because a conversation is private to its owner and a report is shared with each member of the project. A later preview can name the thread after the title of the rendered document, which the report session writes.

#### Scenario: The title comes from the brief
- **WHEN** the caller spawns a report child with the brief title "Interferon response for the lab meeting" from a parent with the title "Private notes on cohort B"
- **THEN** the child title is "Interferon response for the lab meeting"

#### Scenario: A second report session takes its own brief title
- **WHEN** the caller spawns again from the same parent with the brief title "Committee one-pager"
- **THEN** the child title is "Committee one-pager"

## MODIFIED Requirements

### Requirement: The conversation agent starts a report session through one tool

The conversation agent MUST offer the tool `start_report_session`. The tool MUST run the spawn operation with the thread id of the call scope as the parent. The tool MUST NOT accept a parent id as input.

The input MUST carry the structured brief: the title, the objective, the audience, the findings, the exclusions, and the open questions, as the brief contract gives them. The brief holds intent only, and no item names a path, a dataset, or a format. The findings MUST be the findings that the person named, in order of strength, and they MUST be empty when the person named none. The input MUST also carry the optional override of the thin-delta advice.

A call whose scope carries no thread id MUST refuse as typed data in the ok channel. A spawn refusal MUST pass through as typed data, and the arm names the reason. The `no_browser` arm MUST carry the detail of the spawn, thus the agent can tell the user that the deployment has no eyes. A store fault MUST return as typed data with a short detail. A success MUST return the thread id and the title of the child. The tool MUST NOT throw for a degraded condition.

#### Scenario: The tool starts a session

- **WHEN** the agent calls `start_report_session` with a brief, on a live conversation that holds turns
- **THEN** the result carries the thread id and the title of the brief, and the thread listing holds the child

#### Scenario: A scope without a thread id refuses

- **WHEN** the tool runs with a scope that carries no thread id
- **THEN** the result is typed data that names the missing thread id, and no thread is written

#### Scenario: A composition without eyes refuses

- **WHEN** the composition gives no browser and no capture seam, and the agent calls the tool
- **THEN** the result carries the `no_browser` arm with its detail, and no thread is written

#### Scenario: A spawn refusal passes through

- **WHEN** the agent calls the tool from a report thread
- **THEN** the result carries the `parent_not_a_conversation` arm, and no thread is written

### Requirement: The spawn seeds the child context at the anchor

The spawn MUST compose one context message and append it to the child transcript. The message MUST hold the seed text of the brief, as the brief contract formats it, and then a copy of the working-memory render at the moment of the spawn. A later change to the working memory MUST NOT change the seed, because the transcript is append-only.

When the seed write fails after the thread insert, the spawn MUST purge the child. The fault MUST return as typed data, and no context-less report thread survives.

#### Scenario: The seed lands with the thread

- **WHEN** the spawn makes a child for a conversation with a working memory
- **THEN** the child transcript holds one message with the seed text of the brief and the working-memory render
- **AND** the parse of the brief contract gives the brief back from that message

#### Scenario: The seed is frozen at the anchor

- **GIVEN** a spawned child with its seed
- **WHEN** the working memory of the analysis changes afterward
- **THEN** the seed message of the child does not change

#### Scenario: A failed seed removes the child

- **WHEN** the seed write fails after the thread insert
- **THEN** the spawn purges the child, and the result is typed data that names the fault
