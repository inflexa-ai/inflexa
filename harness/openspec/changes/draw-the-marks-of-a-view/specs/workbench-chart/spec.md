## RENAMED Requirements

- FROM: `### Requirement: Each point finds its row`
- TO: `### Requirement: Each point and each mark finds its rows`

## MODIFIED Requirements

### Requirement: Each point and each mark finds its rows

For each layer whose items are rows, the result MUST give the place in the file of each point, in the order of the points. This holds for a point of a line and for a sample too. For each layer of bars, bins, boxes, or whiskers, the result MUST give the list of the places of each mark, in the order of the marks. The places of one mark MUST be in ascending order. A place MUST count the rows that a filter removed. Two rows with one name MUST stay apart. A row with no number for the mark belongs to no mark.

#### Scenario: Two points with one name

- **GIVEN** a table with two rows of the gene `TP53`, and a filter that removes a row before them
- **WHEN** the app reads the row of each of the two points
- **THEN** each point gives its own place in the file

#### Scenario: A p value of 0

- **GIVEN** a gene with a stored p value of 0, which the volcano plot draws as a triangle
- **WHEN** the app reads the row of the triangle
- **THEN** it gets the place of this gene

#### Scenario: The rows of a bin, a bar, and a box

- **GIVEN** a table with two groups, a row with no value, and a filter that removes a row
- **WHEN** the app reads the rows of each bin of a histogram, of each bar, and of each box
- **THEN** each row that passes the filter and has a value is in one mark, in ascending order, and no other row is in a mark

#### Scenario: A line whose rows are not in order

- **GIVEN** a table whose x values are not in order
- **WHEN** the app reads the row of each point of the line
- **THEN** each point gives the row with its x value and its y value

## ADDED Requirements

### Requirement: A bin gives the range of its values

For a histogram, the result MUST give for each bin the least and the greatest value in it, over each group. A bin with no value MUST give none. For a column of numbers, a filter of this range MUST keep exactly the rows of the bin.

#### Scenario: A value on the edge of two bins

- **GIVEN** a histogram of whole numbers, with values on the edges of its bins
- **WHEN** the app makes a filter from the range of each bin
- **THEN** each filter keeps the rows of its bin and no other row
