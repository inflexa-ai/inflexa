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
- **AND** an area selection uses the position axis
