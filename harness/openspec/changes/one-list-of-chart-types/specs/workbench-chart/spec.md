## ADDED Requirements

### Requirement: Parts, slices, polygons, and lollipops find their rows

Each part of a stacked or a normalized bar, each slice of a pie, and each polygon of a radar MUST give the list of the places of its rows. Each head of a lollipop and each variant of a locus plot MUST give its place. A row with no number, a slice of 0, and a part of a bar whose total is 0 MUST be in no mark.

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

- **GIVEN** a lollipop, which draws its largest count first
- **WHEN** the app reads the row of a head
- **THEN** it gets the place of the mutation of this head

### Requirement: The new marks have their colors and their scale

The result MUST give the color of each part, slice, and polygon by the name of its group in the facts, and the color of each class of an oncoprint by its name in the legend. The y axis of a locus plot MUST have the scale `neg_log10`.

#### Scenario: A place on a locus plot is a p value

- **WHEN** the app reads the scale of the y axis of a locus plot
- **THEN** it is `neg_log10`

#### Scenario: The classes of an oncoprint have their colors

- **WHEN** the app makes an oncoprint with two classes
- **THEN** the result gives the color of each class, as the agent sees it

### Requirement: A figure of mutations has a limited count of classes

An oncoprint and a lollipop MUST refuse more than 50 classes with the count, because each class is one layer over the whole plot. The same limit MUST hold for the values of each track of an oncoprint.

#### Scenario: A class for each row

- **WHEN** the column of the classes of an oncoprint or of a lollipop holds 51 classes
- **THEN** nothing draws, and the reason names the 51 classes
