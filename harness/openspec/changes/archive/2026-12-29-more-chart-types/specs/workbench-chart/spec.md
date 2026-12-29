## ADDED Requirements

### Requirement: The marks of relations and of trials find their rows

Each bar of a waterfall plot MUST give the list of the places of its rows. Each period and each event of a swimmer plot, and each point of a beeswarm, MUST give its place. Each node of a network and each sector of a chord diagram MUST give each row that names it.

#### Scenario: Periods and events find their rows

- **GIVEN** a filter that removes the first row of the file
- **WHEN** the app reads the rows of the periods and of the events
- **THEN** each one gives the place of its row in the file

### Requirement: A link finds its rows

For a network and for a chord diagram, the derived chart and the live chart MUST give the rows of each link by the number that the chart runtime gives to the link. Each other type MUST give none. The derived chart MUST give the places in the shown rows, and the live chart the places in the file.

#### Scenario: The rows of a node and of an edge

- **GIVEN** a pair of proteins that the table lists in both directions
- **WHEN** the app reads the rows of the edge
- **THEN** it gets both rows, and each of the two nodes gives them too

### Requirement: The colors of nodes and of sectors

The live chart MUST give the color of each category of a network by its name in the legend, and the color of each sector of a chord diagram by the name of the sector.

#### Scenario: The colors of the sectors

- **WHEN** the app reads the colors of a chord diagram with three sectors
- **THEN** it gets one color for each of the three names
