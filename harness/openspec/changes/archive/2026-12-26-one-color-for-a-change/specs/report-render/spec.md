## ADDED Requirements

### Requirement: A change column

A group column MUST be a change column when each of its values names a change, and one value at least names a direction. The compare MUST ignore the case, spaces, `-`, and `_`. The words are `up`, `upregulated`, `down`, `downregulated`, `notchanged`, `nochange`, `unchanged`, `notsignificant`, `notsig`, and `ns`. A column with more than 24 different spellings, or with a value of more than 40 characters, MUST NOT be a change column. A missing cell is not a value. The values of the whole file MUST decide, and never the rows that a filter leaves.

#### Scenario: A filter hides a value

- **GIVEN** a column of `Up`, `Down`, and `Not changed`, and another one of `Up`, `Down`, and `Mixed`
- **WHEN** a filter hides `Up` in the first one, and `Mixed` in the second one
- **THEN** the first one keeps its colors, and the second one is still no change column

#### Scenario: A column with many spellings

- **WHEN** a group column holds 25 different spellings of the words
- **THEN** it is no change column, and with 24 it is one

#### Scenario: A long name

- **WHEN** a value has 41 characters with its spaces
- **THEN** the column is no change column, and with 40 it is one

### Requirement: The groups of a change column

A chart that splits its rows by a change column MUST give each group the color of the same side of a plain volcano plot, and it MUST put the groups in the order up, down, no change. The rows with a missing cell, where the chart draws them, MUST take the muted color and stand last. A focus MUST replace the colors and keep the order.

An embedding MUST take these colors and no order, because its groups take turns in the order of the file, so that no group covers the others.

#### Scenario: The change on each chart

- **GIVEN** one table of genes with a column of `Up`, `Down`, and `Not changed`, with any of the three in its first row
- **WHEN** a chart splits the table by this column, on each type that splits its rows by a group: a bar, a stacked bar, a normalized bar, a line, a scatter with and with no shapes, a histogram, a box, a violin, a radar, a composition, and a volcano
- **THEN** `Up` is vermilion, `Down` is blue, and `Not changed` is gray in each of them, and the groups stand in this order

#### Scenario: The change on a map

- **WHEN** an embedding colors its cells by a change column
- **THEN** each group has the color of its change, and the turns of the groups stay the ones of the file

#### Scenario: Two group columns in one composition

- **WHEN** a composition splits one series by a change column and another one by the arm
- **THEN** only the groups of the first one take the colors of the change

#### Scenario: A gene with no value in a change column

- **WHEN** one gene has an empty cell in a change column
- **THEN** the other groups keep their colors and their order, and the gene draws in gray after them where the chart draws it

#### Scenario: A focus on one value

- **WHEN** a report puts the focus on `Down` in a bar chart of a change column
- **THEN** `Down` takes the focus color, the others take the muted color, and the groups stand in the order of the change

### Requirement: The null category of a box chart and of a histogram

A box chart and a histogram that split their rows by a column with a null category MUST draw this category in the muted color, as each other chart does.

#### Scenario: Another column with a null category

- **GIVEN** a group column of `significant` and `not_significant`
- **WHEN** a box chart or a histogram splits its rows by it
- **THEN** `not_significant` is gray, and `significant` has the first color of the palette
