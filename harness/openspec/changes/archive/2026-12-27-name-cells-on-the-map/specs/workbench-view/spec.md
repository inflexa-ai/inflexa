# workbench-view Specification

## ADDED Requirements

### Requirement: The view of cells names the points that show their name

The view of cells MUST hold the points of the map that show their name: the place of each row in the file from 0, and its name. The list MUST have the form and the limit of the labelled points of a table, 50 points, and it MUST be empty by default.

#### Scenario: Cells with a name on the map

- **WHEN** a view of cells names two rows as its labelled points
- **THEN** the parse keeps them, a view with no such list has an empty one, and a list of 51 points is refused
