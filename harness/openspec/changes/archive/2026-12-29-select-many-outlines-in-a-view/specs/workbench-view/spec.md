## ADDED Requirements

### Requirement: A free shape can have many outlines

The free shape of an image, and the lasso of a selection or of a filter of cells, can hold 1 to 99 more outlines as `moreOutlines`. The rules MUST be the ones of a saved region. The shape is all outlines together.

#### Scenario: Two outlines that nobody saved
- **WHEN** a person draws two outlines on a map of cells
- **THEN** the selection holds both, and the parse refuses an empty list and more than 100 outlines together

## MODIFIED Requirements

### Requirement: A short view is a complete view

A view of a file MUST name its path as an agent names it, and its version, or null when the host has none. Each member with a default MUST have the default null, false, or empty, thus a text can leave it out. There are two exceptions: the kind of a filter of a region of cells, with the default `region`, and the plane of a volume, with the default `axial`.

A member that joins the contract later MUST have no default, and it MUST be absent in a view that does not use it. A reader of an earlier version refuses a view with a member that it does not know.

#### Scenario: The shortest view of a table

- **WHEN** a reader parses a view that holds only the kind `table` and a path
- **THEN** the view is correct, and a null chart says that the app picks the chart from the columns

#### Scenario: A view for an app of an earlier version

- **GIVEN** a view of an image with one outline
- **WHEN** a reader of an earlier version reads it as this version writes it
- **THEN** it accepts the view
- **AND** a view that uses a new member gives that reader no view, and its message still arrives

### Requirement: A selection of cells is a region or rows

The rule of a selection of cells MUST be a box, a lasso, 1 to 100 names of groups in one column, one row of the table, or a list of 1 to 100 rows. A rule of groups has no map and no corners. A row has its place in the file and its name. A rule of a cell, of a column, or of the values of a table MUST be refused.

#### Scenario: One cell in the table

- **WHEN** a person selects one row of the table of the cells
- **THEN** the selection holds the place and the name of the row, and the parse keeps it

#### Scenario: More cells in the table

- **WHEN** a person selects two rows of the table of the cells
- **THEN** the selection holds the place and the name of each row

#### Scenario: A selected region of two clusters

- **WHEN** a person selects a saved region of the groups `3` and `7`
- **THEN** the selection holds the column, the two names, and the mark of the region

### Requirement: The selection goes before the open tab

Above the limit of a view, the check MUST remove the selection of the open tab as a whole before it removes the open tab. The same applies to the region of an image. It MUST NOT remove corners or outlines of a shape, because the count of the selection belongs to all of them.

#### Scenario: A long lasso beside long filters

- **GIVEN** a view with a lasso of 64 corners, and a filter whose 100 values fill most of the limit
- **WHEN** the host checks it
- **THEN** the file, the chart, and the filter stay, the selection is gone, and `cut` says `the selection`

#### Scenario: A selected region with 50 outlines

- **GIVEN** a view of an image whose selected region has 50 outlines of 16 corners
- **WHEN** the host checks it
- **THEN** the file and the plane stay, the region is gone, and `cut` says `the selection`

### Requirement: An unsafe text leaves the view

The check MUST remove each text that holds a credential, also one with gaps, a NUL, or an unpaired surrogate, with the smallest part of the view that can go with it. A condition that names values, in a filter or in a selection, MUST go as a whole when one of its values is unsafe, because the other values pick other rows or cells. An unsafe text in one part MUST NOT remove a clean text of a different part. It MUST say so in `cut`.

#### Scenario: A filter with a credential

- **GIVEN** a view with two filters, and one of them holds a credential
- **WHEN** the host checks it
- **THEN** the other filter and the chart stay, and the turn starts

#### Scenario: Two unsafe texts in different parts

- **GIVEN** a view with a credential in a filter, and a credential among the names of a selection
- **WHEN** the host checks it
- **THEN** the filter and that name are gone, and the other names stay

#### Scenario: A credential with a gap

- **GIVEN** a view whose search text holds a credential with a line end or an invisible character in it
- **WHEN** the host checks it
- **THEN** the search text is gone, and `cut` says so

#### Scenario: An unsafe name of a group

- **GIVEN** a selection of two groups of cells, and the name of one of them holds a NUL
- **WHEN** the host checks it
- **THEN** the selection is gone, the map stays, and `cut` says so
