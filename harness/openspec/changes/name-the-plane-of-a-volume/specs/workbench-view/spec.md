# Delta: workbench-view

## ADDED Requirements

### Requirement: The view of a volume names its plane

The view of a volume MUST hold the shown plane: `axial`, `coronal`, or `sagittal`. An absent plane MUST be `axial` after the parse, thus an earlier view of a volume stays correct.

#### Scenario: The plane of a volume

- **WHEN** a view of a volume names no plane
- **THEN** the parse gives `axial`, and it refuses a plane that is not in the list

## MODIFIED Requirements

### Requirement: A short view is a complete view

A view of a file MUST name its path as an agent names it, and its version, or null when the host has none. Each member with a default MUST have the default null, false, or empty, thus a text can leave it out. There are two exceptions: the kind of a filter of a region of cells, with the default `region`, and the plane of a volume, with the default `axial`.

#### Scenario: The shortest view of a table

- **WHEN** a reader parses a view that holds only the kind `table` and a path
- **THEN** the view is correct, and a null chart says that the app picks the chart from the columns
