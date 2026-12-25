# cell-draw-order Specification

## Purpose
TBD - created by archiving change draw-cells-in-one-order. Update Purpose after archive.

## Requirements

### Requirement: The index of a cell gives its draw slice

The contracts MUST give one function from the index of a cell to its draw slice, from 0 at the bottom to 15 at the top. The index is the place of the cell in its file. The function MUST use integer arithmetic only, and it MUST load in a browser with no other module.

#### Scenario: The same slice in the app and in the harness

- **WHEN** the app and the harness ask for the slice of the cells 0 to 5
- **THEN** both get 2, 3, 1, 3, 0, and 1

#### Scenario: Thinner slices to the top

- **WHEN** a map has 100,000 cells
- **THEN** the slice 0 holds 40,089 cells, and the slice 15 holds 44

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

### Requirement: The mixed order has a bound

A map whose groups and panels need more than 2,000 layers MUST draw one layer for each group, as a map with no slices.

#### Scenario: A column with a value for nearly each cell

- **WHEN** an embedding takes a group column with 126 values
- **THEN** it draws 126 layers

### Requirement: A filter keeps the order of the cells

A map of a view with a filter MUST draw each shown cell in the slice of its place in the file. The shown groups MUST keep the turn that they have with no filter.

#### Scenario: A filter on a map

- **WHEN** a filter of a view removes the first cells of the file
- **THEN** each other cell keeps its slice

#### Scenario: A filter that removes a group

- **WHEN** a filter of a view removes two of four groups
- **THEN** the other two groups draw in the order that they have on the whole map
