# Spec Delta

## MODIFIED Requirements

### Requirement: The composition derivation
The renderer MUST derive one option from a chart composition: one runtime series for each declared series, over the resolved rows of the one bound table. A transform applies per row, and `rank` ranks the column deterministically with shared ranks on ties. The label column rides each data item, and a static template formatter shows the name with the values. A reference line and a reference band derive as static mark members. Point labels show on the declared top-N subset alone. The label flags MUST survive a series split: when a group channel or a preset classification splits the rows, each flagged row carries its label in the series that holds it. An axis title replaces the raw column name where the author gives one, and a `log` scale maps onto the static axis type.

A dense figure module MUST build its points through the composition, with the semantic axis titles of its preset and its per-row classification. No preset expands into a composition in place of its module. A `volcano` with no `group` and no `color` MUST classify each row against its thresholds, per row and with no aggregate. It emits three series: the two signal categories on the palette, and the null category on the muted chart color by construction. The classification and the guide lines MUST read one threshold pair, thus the color split always lands on the lines. Declared thresholds on the block replace the preset constants, and the defaults stay as they are.

A plotted channel MUST give each coordinate as a number where its column holds magnitudes. A table that arrives as text gives each cell as a string. Thus the `x`, `y`, and `y0` channels read the number of each cell where each cell of the column parses as a number. A column that declares the meaning of a category or of an identifier keeps its cells. A column that holds a name keeps its cells, for example the cluster `01`.

A dense scatter takes its symbol from a ladder. Over the hover threshold, the series takes the larger hit symbol, thus a point stays hoverable. Over the crowd threshold, the series takes a small symbol with reduced opacity instead. Per-point hover is lost in a crowd, thus shape legibility wins there. The derivation MUST stay deterministic, and it MUST compute no aggregate.

Two authoring faults MUST refuse as render problems. A band whose lower bound sits above its upper bound refuses, and the problem names the block. A quick-path transform whose derived name collides with a real table column refuses, and the problem names the collision.

#### Scenario: A text table plots numbers
- **WHEN** the caller derives a `volcano` over a table whose cells are all strings
- **THEN** each point of the option holds two numbers

#### Scenario: A volcano derives from the preset
- **WHEN** the caller renders a `volcano` chart over an effect column and a p column
- **THEN** the option holds a scatter over the effect and the transformed p, with the declared guide lines

#### Scenario: A volcano colors its three categories
- **WHEN** the caller derives a `volcano` with no group channel
- **THEN** the option holds three series, the null series carries the muted color, and the split lands at the guide values

#### Scenario: A declared threshold moves the guide and the split together
- **WHEN** the block declares a significance threshold beside the `volcano` type
- **THEN** the guide line and the classification read that value, and the colors land on the line

#### Scenario: A grouped scatter keeps its point labels
- **WHEN** a composition holds point labels for a top-N subset and a group channel splits the rows
- **THEN** each flagged row carries its label in its own series, and the label count equals the declared count

#### Scenario: The tooltip names the point
- **WHEN** the caller renders a scatter with a label column
- **THEN** each data item carries the label as its name, and the option holds a static template formatter

#### Scenario: A rank transform is deterministic
- **WHEN** the caller derives one composition over the same rows two times
- **THEN** the two options are byte-identical, and a tied value shares its rank

#### Scenario: An area band derives from two columns
- **WHEN** a composition holds an `area` series with `y` and `y0` columns
- **THEN** the option holds the per-row band between the two columns

#### Scenario: The annotations are static members
- **WHEN** a composition holds a reference line and point labels for a top-N subset
- **THEN** the option holds static mark data and per-item label flags, and no function rides the option

#### Scenario: A dense scatter stays hoverable
- **WHEN** the caller derives a scatter over the hover threshold and under the crowd threshold
- **THEN** the series carries the larger hit symbol

#### Scenario: A crowded scatter recedes
- **WHEN** the caller derives a scatter over the crowd threshold
- **THEN** the series carries the small symbol with reduced opacity, and no larger hit symbol

### Requirement: The figure of a volcano plot
A `volcano` chart MUST draw the volcano figure of DESeq2 papers and of EnhancedVolcano. The figure reads the `x` channel for the effect, the `y` channel for the p-value, the optional `label` channel, an optional `group` or `color` channel, and the thresholds. The figure applies `neg_log10` to the p-value.

- With no `group` and no `color`, the figure splits the rows into three categories at the thresholds: down, up, and below a threshold. The third category holds each row that does not pass the two thresholds, thus its name MUST NOT say that a row is not significant. The thresholds default to `0.05` and `1`. The guide lines read the same two values, thus the split lands on the lines.
- The null points draw under the signal points, in the muted gray and smaller. The down points take the blue of the palette, and the up points take its vermilion.
- The legend names each category with the count of its points, for example `Up (118)`.
- With a `group`, each value of the column is one category with a color of the palette and its name in the legend. A value `ns`, `n.s.`, or `not significant`, in any case, and a row with no value draw as the null points.
- A group with no plotted row gives no layer and no name in the legend. A `group` with more than 500 values in the plotted rows is refused with the count.
- With a `color`, one continuous scale colors each point, also a stored p-value of 0. A row with no number in the column draws as a null point.
- The categories of the thresholds select the names, also with a `group` or a `color`, and the guide lines stay.
- The eight most significant signal points that carry a name show the text of the `label` column. The derivation places each name, and a thin leader line joins the name to its point. A name tries the right side, the left side, and the top of its point, then one line further away at each step.
- A name MUST NOT cover another name, a leader line, or a point, and a leader line MUST NOT cross a name or a point. Where no place is free, the name takes the place that covers the fewest points and no name. A name that finds no place clear of the other names draws nothing.
- The derivation places the names one time for each render: the page and each export size. A render measures each place in its frame, that is, a plot size in pixels and the text size of the render. Each frame is a little smaller than the plot that the runtime draws at that size. Thus a name that is clear in the frame is clear in the drawn plot.
- The frames are these:
  - the page: 760 × 285 px at the 12 px text.
  - the 89 mm export: 260 × 160 px at the 9.33 px text.
  - the 183 mm export: 580 × 245 px at the 9.33 px text.
  - the slide: 1600 × 760 px at the 24 px text.
- The page draws the names of the page frame. The option also holds the names of each export size under the export width. The export option takes the names of its width in place of the page names. Thus each SVG file and each PNG file print the names of their own size. No two names print on top of each other at any size.
- The page frame reads a window 1280 px wide. On a narrower window, the plot is smaller than its frame. Thus the runtime also hides a name that overlaps another name.
- The names ride one series after the points. Thus the names draw over the points.
- The effect axis is symmetric around zero. Each end is the round number at or past the largest effect and the effect threshold.
- The p axis starts at zero.
- A row with no p-value draws no point, and it counts in no category.
- A stored p-value of 0 states that the true p sits under the resolution of the test, and `neg_log10` gives it no value. Such a row draws an upward triangle at the largest finite −log10 p of the table. Where no finite p passes the significance line, the triangle draws one unit over the line. The effect of the row selects its category, as for each other row. The row counts in that category, and it can show its name.
- The label of the p guide prints the threshold as each number of a chart prints, for example `p 1e-7`.

The figure computes these summaries from the rows:

- The count of each category: the count of the rows that the split puts in it.
- The labeled rows: the signal rows with a name, in the order of the p-value, at most eight. A stored zero comes first. A tie keeps the order of the rows.
- The place of each name in each frame: the first free place in the order of the sides and the steps, in the order of the labeled rows.

The figure MUST refuse a block with no `x` channel or no `y` channel, and a `group` beside a `color`. The problem names the channel.

#### Scenario: The null points draw under the signal points
- **WHEN** the caller derives a `volcano` over the pasilla table
- **THEN** the null series is gray, its points are smaller, and it draws under the down series and the up series

#### Scenario: The legend counts each category
- **WHEN** the table holds 107 down rows, 118 up rows, 8,541 null rows, and some rows with no p-value
- **THEN** the legend reads `Down (107)`, `Up (118)`, and `Below a threshold (8,541)`

#### Scenario: Eight signal points show their names
- **WHEN** the most significant signal row carries no name, and the ninth signal row carries a name
- **THEN** the eight signal rows after the first show their names, and the null rows show none

#### Scenario: No name covers a name or a point
- **WHEN** the caller derives a `volcano` over the pasilla table
- **THEN** the box of each name overlaps no other box and holds no point, and each name carries a leader line to its point

#### Scenario: No name covers a name at any size
- **WHEN** the caller derives a `volcano` over the pasilla excerpt, and makes the export option of each export size
- **THEN** in the frame of the page and of each export size, the box of each name overlaps no other box
- **AND** the export option holds no member that is not a field of the chart runtime

#### Scenario: A narrow page hides an overlapped name
- **WHEN** the caller derives a `volcano`
- **THEN** the series of the point names tells the runtime to hide a name that overlaps another name

#### Scenario: A stored zero draws at the top as a triangle
- **WHEN** a gene with the effect −2.5 holds the stored p-value 0
- **THEN** an upward triangle in the down color draws at the largest finite −log10 p of the table
- **AND** the gene counts in the down category, and it shows its name first

#### Scenario: A significant gene with a small effect
- **WHEN** a gene holds the adjusted p-value 1e-9 and the effect 0.4, and the thresholds are the defaults
- **THEN** the gene counts in the category `Below a threshold`, and no text of the legend calls it not significant

#### Scenario: The p guide prints a small threshold
- **WHEN** the block declares the significance threshold 1e-7
- **THEN** the label of the p guide reads `p 1e-7`, and the default guide reads `p 0.05`

#### Scenario: The effect axis is symmetric
- **WHEN** the largest effect is 5.93
- **THEN** the effect axis spans from −6 to 6

#### Scenario: A volcano with a group column
- **WHEN** the block gives a `group` column with the values `immune` and `Not significant`
- **THEN** the `immune` points take the first color of the palette, the others draw gray and smaller, and the names are the ones of the block with no group
