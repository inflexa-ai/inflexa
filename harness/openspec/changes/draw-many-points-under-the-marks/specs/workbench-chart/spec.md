## ADDED Requirements

### Requirement: Many points have one paint

A layer of 2,000 points or more MUST draw as one path in the picture of the agent and in the plot of the app, thus both have the same shades. The layers of a map of cells MUST count together. In a chart with more than 10,000 points, each layer MUST draw as one path. A layer whose points have their own colors or sizes MUST keep them.

#### Scenario: The same paint in the app and in the picture

- **GIVEN** a chart with 3,000 points in one layer
- **WHEN** the agent draws the view, and the app makes its plot
- **THEN** both draw the layer as one path, and with 1,000 points neither does

#### Scenario: Many small layers

- **GIVEN** a scatter plot with 12,000 points in 10 groups
- **WHEN** the agent draws the view, and the app makes its plot
- **THEN** both draw each group as one path
