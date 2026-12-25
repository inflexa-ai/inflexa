## ADDED Requirements

### Requirement: The rows with no category have a name

A chart MUST give the rows with an empty cell in a category column the name `No group`: on the axis, in the legend of a stacked bar, on a slice, and on an indicator of a radar. It MUST NOT print `undefined`. A column that the table lacks MUST still refuse. When the column holds that name as a category, the rows with no category MUST have the name `No group (empty)`, with ` (empty)` again for each further match, thus the two never share one place. These rows MUST take no part in the order of the categories by a column. A composition and a dot plot draw no such row, thus their axes MUST list no category for them. A bar, a line, a scatter, a histogram, a box, and a violin with a `group` channel MUST state the group of the rows with no group as null.

#### Scenario: A bar of the rows with no arm
- **GIVEN** a table with the arms `A` and two rows with no arm
- **WHEN** the caller draws a bar chart of a value by arm
- **THEN** the axis shows `A` and `No group`, and the bar of the two rows stands at `No group`

#### Scenario: A category with the same name
- **GIVEN** a column that holds the text `No group` and an empty cell
- **WHEN** the caller draws a bar chart over it
- **THEN** the chart has two categories and two bars that do not cover each other

#### Scenario: A column that the table lacks
- **WHEN** the caller draws a bar chart over a column that no row and no header has
- **THEN** the chart refuses, and the refusal names the column

#### Scenario: An order by a column
- **GIVEN** two rows with no arm, and one of them has no cell in the order column
- **WHEN** the caller orders the arms by that column
- **THEN** the chart draws

### Requirement: An outlier stands over the box of its group

The outliers of a box chart with two groups or more MUST stand at the middle of the box of their group. The outliers of a chart with one box for each category MUST stand on the category.

#### Scenario: One outlier in each of three groups
- **GIVEN** one category with three groups, and one outlier in each group
- **WHEN** the caller draws a box chart with no samples
- **THEN** each outlier stands over the box of its own group
