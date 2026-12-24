## ADDED Requirements

### Requirement: A chart names the tests of a run

A bar chart and a box plot of a view MUST take an optional table of tests: its path, and its columns of the first group, the second group, and the p value. An optional column names the category of a test. The view MUST hold no p value. A column of the category with no column of groups in the chart MUST be refused.

#### Scenario: A box plot with a test

- **WHEN** a view of a box plot names a table of tests with its three columns
- **THEN** the parse keeps them

#### Scenario: A category with no group

- **WHEN** the tests name a category, and the chart has no group
- **THEN** the parse fails and names the rule

### Requirement: The table of tests passes the access decision

The files of a view MUST include its table of tests. A person who cannot read that table MUST get no content of the view through the agent.

#### Scenario: The person loses the drive of the tests

- **GIVEN** a thread with a view of a box plot whose table of tests is on another drive
- **WHEN** the person loses that drive and sends the next message
- **THEN** the model gets no content of the view

### Requirement: The tests come from a run

`draw_chart` MUST refuse a table of tests that is no file of a step of a run, and the reason MUST say where a test comes from.

#### Scenario: A table that the agent wrote

- **WHEN** a view names a table of tests in the files of the conversation
- **THEN** the tool gives the reason, and nothing is drawn
