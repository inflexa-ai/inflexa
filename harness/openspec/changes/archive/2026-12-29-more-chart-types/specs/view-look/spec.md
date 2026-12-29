## ADDED Requirements

### Requirement: A waterfall plot and a beeswarm draw their settings

A waterfall plot MUST draw the limits of its y axis, the hidden groups, the look, and the choice to hide the lines. A beeswarm MUST draw the limits of its x axis, the hidden groups, and the look. The lines of a waterfall plot MUST stay when a person hides a group. A network, a chord diagram, and a swimmer plot MUST name each such setting as left out.

#### Scenario: The settings of a waterfall plot

- **WHEN** a person hides the group of the first bars
- **THEN** its bars go, and both lines stay

#### Scenario: The settings of a beeswarm

- **WHEN** a person hides a group, sets the size of the points, and sets the end of the x axis
- **THEN** the chart draws the three settings, and it names none as left out
