## ADDED Requirements

### Requirement: The name of an empty category is no group

When the group column of a bar, a line, a scatter, or a box chart is its category column too, the rows with an empty cell MUST have the group null, and their series MUST NOT have the name `No group`. Only the axis MUST show the name `No group`. A real group with the name `No group` MUST stay a group of its own.

#### Scenario: A chart whose group column is its category column

- **GIVEN** a table with the arms `a` and `No group`, and rows with no arm
- **WHEN** the caller draws a chart of a value by arm, grouped by arm
- **THEN** the groups are `a`, null, and `No group`, and the axis shows `a`, `No group (empty)`, and `No group`

#### Scenario: A view hides the rows with no group

- **GIVEN** the same chart in a view that hides the group null
- **WHEN** the chart draws in the app and in the picture of an agent
- **THEN** only the rows with no arm leave the plot
- **AND** a view that hides `No group` hides only the rows of that arm
