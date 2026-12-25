# Delta: cell-draw-order

## MODIFIED Requirements

### Requirement: A map of groups draws its cells in the order of the slices

An embedding with a group MUST draw the slices from the bottom to the top. In the slice `s`, the group at the place `g` of the `G` groups MUST draw at the place `(g + s) % G`, thus no group draws last in each slice. The groups MUST be all groups of the file, in the order in which its reader gives them: the categories of the column, or the first appearance in a column with no categories. A value outside the categories MUST come after them, in the order of the first appearance. Each group MUST keep one color and its name, and each cell MUST draw one time with its row.

#### Scenario: Two groups in one place

- **GIVEN** 400 places that each hold ten cells of a group A, and later in the file ten cells of a group B
- **WHEN** the embedding draws
- **THEN** each group is on top in 35 to 65 of 100 places

#### Scenario: A group with its first cell in a high slice

- **WHEN** a group has only cells of higher slices
- **THEN** each group has the color that its place among the groups gives

#### Scenario: A file with categories

- **GIVEN** a Parquet file whose group column has the categories `Mast`, `B cell`, `NK`, and `T cell`, no cell of `Mast`, and a first cell of `T cell`
- **WHEN** the agent draws the map of the file
- **THEN** the groups turn in the order of the four categories

#### Scenario: A file with no categories

- **WHEN** the group column of a file holds plain text
- **THEN** the groups turn in the order of their first cells

#### Scenario: A value outside the categories

- **GIVEN** a table whose group column has the categories `s2`, `empty`, and `s0`, and cells of `s0`, `s1`, and `s2`
- **WHEN** the map draws
- **THEN** the groups turn in the order `s2`, `empty`, `s0`, `s1`, and each group keeps its color
