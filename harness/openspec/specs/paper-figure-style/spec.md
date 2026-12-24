# paper-figure-style Specification

## Purpose
The style of a figure for a paper that a script of an agent draws, and the recipes for the charts that no builder of the harness draws.

## Requirements

### Requirement: The skills state one style for the figure of a paper

The skill that each agent of the sandbox has MUST state one style for a figure: a PDF and an SVG of the same figure, a width of 89 mm or 183 mm, text of 5 to 7 points, and text that an editor can change. It MUST give the settings for Python and for R. It MUST say that a plot of more than 10,000 marks draws its marks as a raster of 300 DPI and keeps its text as text.

#### Scenario: A figure of Python in the style

- **WHEN** a script applies the Python settings and saves a figure for one column
- **THEN** the page of the PDF and the SVG are 89 mm wide
- **AND** the words of the axis are text in the SVG, and the PDF holds TrueType fonts

#### Scenario: A figure of R in the style

- **WHEN** a script applies the R settings and saves a figure for one column
- **THEN** the page of the PDF and the SVG are 89 mm wide, and the words of the axis are text in the SVG

### Requirement: The skills give a recipe for each chart with no builder

The skill MUST give a recipe for the spatial tissue map, the cell communication chord, the waterfall of the best response, the swimmer plot, the significance marks on a box plot, the alluvial plot, the differential-abundance beeswarm, the network of enriched sets, the tree with annotation rings, and the SHAP beeswarm. Each recipe MUST name the columns that it reads, and it MUST use only a package that the sandbox has. The significance marks and the differential-abundance beeswarm show a test result: each one MUST take the corrected p value from a table of the results, by default with the correction of Benjamini and Hochberg, and it MUST NOT compute a test of its own.

#### Scenario: A recipe runs with no network

- **WHEN** a recipe runs in the sandbox on a table with the columns that it names
- **THEN** it writes the figure in the style, and it downloads nothing
