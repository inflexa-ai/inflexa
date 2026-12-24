# workbench-chart Specification

## MODIFIED Requirements

### Requirement: The plot of the app is the chart of the agent

The harness MUST export a function that makes the chart of a view from the typed columns of its table and the size of the chart in pixels, with the labels of its axes, in a module that a browser can load. It MUST apply the filters of the view. Its facts MUST be equal to the facts that `draw_chart` gives for the same view and file, but a chart of another size can have no place for a name that the picture has, and the reverse. A view that `draw_chart` refuses for its columns, its values, its limits, or its filters MUST give the same reason.

#### Scenario: A volcano plot with a filter

- **GIVEN** a table of genes and a view with a volcano plot and a filter of the effect
- **WHEN** the app makes the chart, and the agent draws the same view
- **THEN** both have the same counts of the groups and the same named genes

#### Scenario: Each filter together leaves no row

- **WHEN** no row passes the filters of the view
- **THEN** the function gives the reason with the count of the rows of the file

#### Scenario: A small plot

- **GIVEN** a volcano plot with ten names at the size of the page
- **WHEN** the app makes it for a chart of 260 by 180 pixels
- **THEN** the facts hold only the names that draw at this size
