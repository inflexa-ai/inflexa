## ADDED Requirements

### Requirement: A view has each type of a report

One list MUST give the types of a chart, for a view and for a chart block of a report. A type of the list with no member in the view MUST NOT compile. A type MUST have the same name in both.

#### Scenario: One list for a report and a view

- **WHEN** a reader compares the types of a view and the types of a chart block
- **THEN** both hold the same names

#### Scenario: A type of a report in a view

- **WHEN** a view names a pie, a radar, a stacked bar, a normalized bar, an oncoprint, a lollipop, or a locus plot with its columns
- **THEN** the view is correct

#### Scenario: A part with no group

- **WHEN** a radar, a stacked bar, or a normalized bar has no `group`
- **THEN** the parse fails and names `group`

### Requirement: A track is a file of the view

A lollipop MUST accept a table of the protein domains, and a locus plot MUST accept a table of the genes: the path, the start, the end, and the name of each feature. The files of a view MUST include this table. A person who cannot read it MUST get no content of the view through the agent.

#### Scenario: The track of a lollipop is a file of the view

- **WHEN** an agent draws a lollipop with a table of domains
- **THEN** the picture has the names of the domains, and the view of the app names the canonical path of the table

#### Scenario: The person loses the drive of the domains

- **GIVEN** a thread with a view of a lollipop whose table of domains is on another drive
- **WHEN** the person loses that drive and sends the next message
- **THEN** the model gets no content of the view
