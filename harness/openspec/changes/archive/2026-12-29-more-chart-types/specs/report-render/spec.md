## ADDED Requirements

### Requirement: The network figure

A `network` chart MUST draw one node for each name of the `x` and the `y` column, and one edge for each pair of names. The rows of one pair, in either direction, MUST be one edge with the largest `value`. The figure MUST compute the place of each node, and the same table MUST give the same places. Each edge MUST name its nodes by their number.

#### Scenario: The same table gives the same places

- **WHEN** the figure draws one table two times
- **THEN** each node has the same place in both

#### Scenario: Two names that differ in a space are two nodes

- **WHEN** a table holds `T_cell`, `T cell`, and `T cell ` with a space at its end
- **THEN** the network has three nodes with these names

### Requirement: A node of a network has a row

A row with an empty `y` MUST be the node `x` itself, and its cells MUST give the size, the category, or the color of the node. A node with no category and no color value MUST draw gray.

#### Scenario: The colors of the nodes

- **GIVEN** a `group` column that only one node has
- **WHEN** the figure draws the network
- **THEN** this node has the color of its category, and each other node is gray

### Requirement: A network refuses a table that it cannot draw

The figure MUST refuse a row with no name in `x`, an edge from a node to itself, a weight that is no number or is under 0, two rows of one node, a look with no row of a node, more than 300 nodes, and more than 2,000 edges.

#### Scenario: A network of 302 nodes

- **WHEN** a table names 302 nodes
- **THEN** nothing draws, and the reason names the 302 nodes

### Requirement: The chord figure

A `chord` chart MUST draw one sector for each name of the `x` and the `y` column, and one ribbon for each pair of a source and a target. The rows of one pair MUST add up. With no `value` channel, a ribbon MUST count its rows. A ribbon MUST take the color of its source. A flow from a member to itself MUST draw. A flow of 0 MUST NOT draw. A row of 0 MUST count for its sector and for its ribbon, when another row draws them. A sum MUST show no rounding error.

#### Scenario: The rows of one pair add up

- **WHEN** two rows from `T` to `B` have the sizes 2 and 3
- **THEN** one ribbon has the size 5

#### Scenario: A flow with no size counts its rows

- **WHEN** the chart names no `value`
- **THEN** the size of each ribbon is the count of its rows

### Requirement: A chord diagram refuses a table that it cannot draw

The figure MUST refuse a row with no source or no target, a size that is no number or is under 0, a table with no flow over 0, sizes whose sum is no finite number, and more than 50 sectors.

#### Scenario: A flow with no target

- **WHEN** a row names a source and no target
- **THEN** nothing draws, and the reason names the source

### Requirement: The waterfall figure

A `waterfall` chart MUST draw one bar for each patient, from the largest increase to the largest decrease. It MUST draw a line at an increase of 20 percent and at a decrease of 30 percent. The bars MUST take the color of their `group`, in the order of the rows. A row with no number MUST NOT draw. Two rows of one patient MUST be refused, also when one has no number. The axis MUST hold each bar of the table, thus a line keeps its place when a person hides a group.

#### Scenario: The bars go from the largest increase to the largest decrease

- **WHEN** the rows of the patients are in another order
- **THEN** the axis names the patient with the largest increase first

### Requirement: The swimmer figure

A `swimmer` chart MUST draw one lane for each patient, in the order of the rows. A row with a `low` and a `high` MUST be a period, and a row with an empty `high` MUST be an event at `low`. A period with a `censor` over 0 MUST end in an arrow. Each kind of an event MUST have a color and a symbol. The figure MUST refuse a row with no patient or no start, and a period whose end is no number or comes before its start.

#### Scenario: A patient who goes on

- **WHEN** the row of a period has 1 in the `censor` column
- **THEN** its bar ends in an arrow

### Requirement: The beeswarm figure

A `beeswarm` chart MUST draw one point for each row with a number in `x` and a category in `y`. The points of one category that have near values MUST stand beside each other inside of the lane. The figure MUST compute each place, with no random value. A `color` column MUST give a color scale, and a point with no number there MUST draw gray. A line MUST show the 0 when the values are on both sides of it.

#### Scenario: The points of one value stand beside each other in their lane

- **WHEN** five rows of one category have the same value
- **THEN** the five points have five places, and each one is inside of the lane

#### Scenario: A point with no color value stays

- **WHEN** a row has no number in the `color` column
- **THEN** its point draws gray

### Requirement: The groups of a chart have a limit

A `network`, a `waterfall`, a `swimmer`, and a `beeswarm` MUST refuse a `group` column with more than 50 values. The reason MUST name the column and the count.

#### Scenario: A group for each row

- **WHEN** a `group` column has 51 values
- **THEN** nothing draws, and the reason names the 51 classes

### Requirement: The hover names the numbers of the table

The hover of a mark MUST show only numbers that the table holds or that the figure adds up from it. It MUST NOT show the place of a mark in the plot.

#### Scenario: The hover of a beeswarm names the value, and not the place in the lane

- **WHEN** a reader hovers a point with the value -0.6
- **THEN** the hover shows -0.6

#### Scenario: The hover of a colored beeswarm names both numbers

- **WHEN** a point has the value -0.6 and the color value 0.98
- **THEN** the hover shows each number with the name of its column

#### Scenario: The hover of a period names its start and its end

- **WHEN** a reader hovers a period from 3 to 15
- **THEN** the hover shows the start 3 and the end 15

#### Scenario: The hover of a node or a sector with no number is its name

- **WHEN** a node of a network has no color value, or a reader hovers a sector of a chord diagram
- **THEN** the hover shows the name alone

#### Scenario: A sum of parts shows no rounding error

- **WHEN** two rows of one flow have the sizes 0.1 and 0.2
- **THEN** the hover shows 0.3
