## ADDED Requirements

### Requirement: Each count mark finds its source rows

Each mark of a chart that counts filtered rows MUST give the places of all its contributing rows in ascending order.

#### Scenario: Count mark after a filter

- **GIVEN** repeated rows for a mark and a filter that skips an earlier row
- **WHEN** the workbench reads the row list of the count mark
- **THEN** it gets the original file position of each contributing row

#### Scenario: A person presses a count mark

- **WHEN** a person presses a bar, a slice, or a cell that counts rows
- **THEN** the selection uses the category in `values` and the second category in `group` when present

#### Scenario: A person presses a count stem

- **WHEN** a person presses a counted lollipop stem
- **THEN** the selection uses a range containing the position and the optional Color group
- **AND** if the stem combines padded colors, the selection uses the original colors as `values` and the position as `group`
- **AND** if the original colors exceed the selection's value limit, the mark still gives its source rows and has no press rule
- **AND** an area selection uses the position axis

## MODIFIED Requirements

### Requirement: Parts, slices, polygons, and lollipops find their rows

Each part of a stacked or a normalized bar, each slice of a pie, and each polygon of a radar MUST give the list of the places of its rows. Each counted lollipop head MUST give the list of the places of its contributing rows. Each lollipop head with a supplied value and each variant of a locus plot MUST give its place. A row with no number, a slice of 0, and a part of a bar whose total is 0 MUST be in no mark.

#### Scenario: The rows of the parts of a stacked bar

- **GIVEN** a table with a filter that removes its first row, and a part with no number
- **WHEN** the app reads the rows of each part
- **THEN** each part gives the place of its row in the file, and the part with no number gives none

#### Scenario: The rows of a polygon of a radar

- **WHEN** the app reads the rows of a polygon
- **THEN** it gets the places of the rows of its corners, in ascending order

#### Scenario: The slices of a pie and of a donut

- **WHEN** a view of a pie sets `donut`
- **THEN** the slices, their rows, and their colors stay, and the pie has a hole

#### Scenario: The row of the head of a lollipop

- **GIVEN** a lollipop with a supplied Value, which draws its largest value first
- **WHEN** the app reads the row of a head
- **THEN** it gets the place of the mutation of this head

#### Scenario: The rows of a counted lollipop head

- **WHEN** the app reads the rows of a counted head
- **THEN** it gets each contributing row in ascending order
