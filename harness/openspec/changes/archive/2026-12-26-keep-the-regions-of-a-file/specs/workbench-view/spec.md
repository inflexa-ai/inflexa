## ADDED Requirements

### Requirement: The view of an image holds a rectangle or a free shape

The region of a view of an image MUST be a rectangle with its two ranges, or 3 to 64 corners, in pixels of the shown image. It MUST be null by default.

#### Scenario: A free shape
- **WHEN** a view of an image holds a region with five corners
- **THEN** the parse keeps them, and it refuses two corners

### Requirement: The view of a volume holds a shape on a slice

The view of a volume MUST hold a region or null: 3 to 64 corners as triples in mm in RAS on one slice of the shown plane, and `through`, a point on the last slice, or null for one slice.

#### Scenario: A shape on some slices
- **WHEN** a view of a volume has a region with three triples and a point as `through`
- **THEN** the parse keeps them, and it refuses a corner with two numbers

### Requirement: A selected shape names its saved region

The region of an image, the region of a volume, and a box and a lasso of cells MUST hold the ID and the name of the saved region that they show, or null, which is the default.

#### Scenario: An unsaved shape
- **WHEN** a view holds a shape with no saved region
- **THEN** the parse gives null for it

### Requirement: The view of a file names cells of a notebook

The place of a view of a file MUST also be a range of cells: the first and the last cell, by their place in the file from 1. The first one MUST NOT be after the last one.

#### Scenario: Two cells of a notebook
- **WHEN** a view of a file has the cells 3 to 4 as its place
- **THEN** the parse keeps them, and it refuses the cells 4 to 3

### Requirement: The agent reads the unit of a shape

When a view holds a shape on an image, a volume, or a map of cells, the record for the agent MUST say its unit: pixels of the full image, mm in RAS with the direction of each axis, or the coordinates of the map.

#### Scenario: A shape on a scan
- **WHEN** a message comes with a view of a volume on the plane `axial` with a region
- **THEN** the record says that a corner is x, y, and z in mm in RAS

#### Scenario: A view with no shape
- **WHEN** a message comes with a view of a volume with no region
- **THEN** the record says no unit
