## ADDED Requirements

### Requirement: A figure keeps the top band of its body clear
A figure that places its own grid MUST keep its plot and its text under the band of a chart toolbox at the top of the page body. An app can then show its controls there. A `forest` and a square figure keep the top margin of the figure in each column box.

#### Scenario: A figure keeps its plot clear of the toolbox
- **WHEN** the caller derives a `forest`, `roc`, `embedding`, or `gsea` chart
- **THEN** no plot area and no text lies in the band

### Requirement: A static form for each block kind
The renderer MUST give each of the eight block kinds a rendered form. The renderer makes each layout decision, and no markup comes from the document.

A text block with a list MUST render the list after its prose paragraphs, as ordered or unordered list markup by the flag. Each item escapes exactly as a paragraph does, and the list fills the content column. A text block with a list and an empty prose renders the list alone.

The table block MUST render as table markup with its printed cells, up to the print bound of 1,000 rows, and a status line MUST state the shown rows against the rows of the artifact.

#### Scenario: A section renders as a heading by depth
- **WHEN** the caller renders a section with a nested child section
- **THEN** the outer title renders as a higher heading level than the inner title

#### Scenario: A metric renders as a labeled value
- **WHEN** the caller renders a metric block with a scalar value entry
- **THEN** the page shows the label and the scalar value together

#### Scenario: A table shows its rows
- **WHEN** the caller renders a table block whose value entry holds three rows
- **THEN** the markup holds the three rows in printed form

#### Scenario: A figure renders from the supplied source
- **WHEN** the caller renders a figure block with a figure source string and a caption
- **THEN** the page holds an image with that source, and the caption below it

#### Scenario: An empty table keeps its card
- **WHEN** the caller renders a table block whose value entry holds zero rows and named columns
- **THEN** the card holds the title and the header row, and the status states zero rows

#### Scenario: An empty chart still renders its card
- **WHEN** the caller renders a chart block whose value entry holds zero rows
- **THEN** the page holds the card with an SVG that draws no point

#### Scenario: An enumeration renders as a list

- **WHEN** the caller renders a text block with a lead sentence and six ordered items
- **THEN** the page holds the paragraph and an ordered list with the six items

#### Scenario: A list stands alone

- **WHEN** the caller renders a text block with an empty prose and three unordered items
- **THEN** the page holds the unordered list, and no empty paragraph

### Requirement: The navigation of the file
The page MUST hold a left-side navigation with one anchor for each top-level section. Each anchor MUST target its section by the section block id.

The links MUST need no script.

#### Scenario: The navigation lists the top-level sections
- **WHEN** the caller renders a document with three top-level sections
- **THEN** the navigation holds three anchors, and each anchor targets its section id

### Requirement: The file stands alone
The HTML file MUST hold everything that it shows. The style rules, the fonts, the figures, and the chart pictures MUST be inside the file, and the file MUST hold no script. It MUST reference no asset path and no CDN host. A navigation link to a paper and to the Inflexa site is the one permitted remote reference.

#### Scenario: The page loads no resource
- **WHEN** the caller renders any valid view
- **THEN** each `src` and each `url()` of the file is a data URL, and the file holds no `<script`

#### Scenario: The file opens with no network
- **WHEN** a browser opens the file offline
- **THEN** no request leaves the file

### Requirement: The wide chart grammar derives
The renderer MUST derive each new channel as content, with no style field on the block. A row whose `color`, `size`, `low`, or `high` cell is not numeric drops, as a row with no `x` value drops. An `orderBy` key that is not numeric compares as text.

A `color` channel MUST derive a continuous visual map over the numeric column. A column whose values cross zero takes the diverging scale centered on zero, and every other column takes the sequential scale. The heatmap `value` reads the same zero-crossing rule. A `color` channel is legal on a scatter, a bar, an embedding, and a dot plot, and a refusal names each other form. A `size` channel MUST derive a second visual map over the symbol size, on a scatter, a forest, and a dot plot. A series with a `color` or a `size` channel takes no large-render path, because that path draws one fill. A `color` channel beside a `group` channel is a refusal, because one chart colors by one channel.

A `low` channel and a `high` channel MUST derive an interval around each plotted value, through the named `interval` renderer. The interval lies along the value axis: on a bar it is the value axis of the orientation, and on a scatter it is the axis that draws no category. On a grouped bar each interval sits over its own bar, at the band offset of its group. A row whose bound sits on the wrong side of its value is a refusal that names the row. The interval is legal on a bar and a scatter, and a refusal names each other form. The interval series carries no legend entry.

A `facet` channel MUST split the table into one panel for each category value, in first-appearance order. Each panel carries its own axis pair and one label, and the panels share one axis range on each axis. One panel takes the full width after the title band and the scale band. Two panels take half of that width each, and three or more lay out three to a row. The chart body grows 360 px of height for each row of panels after the first. A facet is legal on a scatter, a line, a bar, the two stacked forms, and an embedding. A facet with more than twelve panels is a refusal.

A facet on a `stacked-bar` or a `normalized-bar` MUST draw the panels of the stacked form, with the layout of a faceted composition. Each panel stacks the parts of its own rows. Thus two panels can hold one pair of a category and a group, and a pair that occurs two times in one panel refuses. Each panel lists every category and every group of the table in one order. Thus a group keeps its color and its place in the stack. The value axis of each panel reads one range: from 0 to 1 for the normalized bar, and the round range of the largest stacked total of any panel for the stacked bar.

An `orderBy` on a category channel MUST sort the categories in the declared direction. The sort key of a category is the value of the named column. That value MUST be one value across the rows of the category. A category whose rows hold two different keys refuses, and the refusal names the category. A tie between categories keeps the first-appearance order. The heatmap reads an order on `x` and on `y` alike.

A `focus` list MUST color each named category with the one focus color, and mute every other category. On a bar with no group the categories are the values of `x`. On a chart with a group channel the categories are the group values. A focus is legal on a bar and the two stacked forms, and on a grouped scatter, line, box, violin, and radar. A focus beside a `color` channel refuses, and a focus value that no category holds refuses.

Each bar item of a bar chart with twelve items or fewer, counted across the series, MUST carry a value label. The label text is the shown form of the number helper, as a static per-item string. The label of a negative bar sits under its end. The stacked forms carry no value label. A bar that carries an interval carries no value label, because the whisker stands where the label would stand.

A bar that derives through the composition MUST keep zero on its value axis, as the base bar rule does. Each bar series states a category gap of 20 percent, thus an interval sits over the center of its own bar.

A composition MUST refuse an `orderBy` on a series after the first, because the axes read the first series. A `line`, an `area`, or a `step` over an ordered category axis draws its points in the order of that axis. A composition whose series name two different `color` columns, or two different `size` columns, MUST refuse, because one chart colors by one channel. A focus on a grouped `area` or `step` series MUST refuse.

A figure can ask the composition to draw the high colors on top. Each series then draws its points in the ascending order of the color.

#### Scenario: An embedding colors by expression
- **WHEN** the caller derives a scatter with a `color` channel over a column that holds no negative value
- **THEN** the option holds one continuous visual map over the color dimension with the sequential scale, and the series takes no large-render path

#### Scenario: A fold change colors on the diverging scale
- **WHEN** the caller derives a scatter with a `color` channel over a column that crosses zero
- **THEN** the visual map takes the diverging scale, and zero sits at its center

#### Scenario: A z-score heatmap diverges
- **WHEN** the caller derives a heatmap whose `value` column crosses zero
- **THEN** the visual map takes the diverging scale, and zero sits at its center

#### Scenario: The dot plot sizes by count
- **WHEN** the caller derives a scatter with a `size` channel and a `color` channel
- **THEN** the option holds two visual maps, one over the symbol size and one over the color

#### Scenario: A non-numeric color cell drops its row
- **WHEN** one row of a colored scatter holds the text `NA` in the color column
- **THEN** that row draws no point, and the other rows draw

#### Scenario: A forest plot draws its intervals
- **WHEN** the caller derives a scatter whose `y` is a category column with `low` and `high` channels
- **THEN** the option holds one custom series that names the `interval` renderer, and each item carries the value and its two bounds along `x`

#### Scenario: A grouped bar keeps each interval over its bar
- **WHEN** the caller derives a grouped bar with `low` and `high` channels over two groups
- **THEN** each interval item carries the band offset of its group, and the two offsets differ

#### Scenario: A reversed bound refuses
- **WHEN** a row holds a `low` value above its plotted value
- **THEN** the render returns a `RenderProblem` that names the block id and the row

#### Scenario: A facet splits the table
- **WHEN** the caller derives a scatter with a `facet` channel of four values
- **THEN** the option holds four grids in a two-row layout, one axis pair for each grid with one shared range, and four panel labels

#### Scenario: A composition splits by condition
- **WHEN** the caller derives a `normalized-bar` of the cell types of each donor with a `facet` channel on the condition
- **THEN** the option holds one panel for each condition, and each panel stacks the shares of its own rows
- **AND** each value axis runs from 0 to 1

#### Scenario: A pair occurs two times in one panel
- **WHEN** a `stacked-bar` with a `facet` channel holds one donor and one cell type two times under one condition
- **THEN** the render returns a `RenderProblem` that names the pair

#### Scenario: A wide facet refuses
- **WHEN** the caller derives a scatter with a `facet` channel of thirteen values
- **THEN** the render returns a `RenderProblem` that names the block id and the panel count

#### Scenario: The leaf order sorts the heatmap
- **WHEN** the caller derives a heatmap whose `x` and `y` channels carry `orderBy` on two leaf-order columns
- **THEN** the two category axes list the values in the order of those columns

#### Scenario: A conflicting order key refuses
- **WHEN** one category holds two different values in its `orderBy` column
- **THEN** the render returns a `RenderProblem` that names the block id and the category

#### Scenario: The focus colors the finding
- **WHEN** the caller derives a bar with a `focus` list of two categories
- **THEN** the two bars carry the one focus color, and each other bar carries the muted color

#### Scenario: A small bar chart labels its values
- **WHEN** the caller derives a bar over six categories
- **THEN** each item carries a static label with the shown form of its value, and no function rides the option

#### Scenario: A busy bar chart carries no labels
- **WHEN** the caller derives a bar over thirty categories
- **THEN** no item carries a value label

#### Scenario: A bar with an interval carries no label
- **WHEN** the caller derives a bar of six categories with `low` and `high` channels
- **THEN** no item carries a value label, and the value axis keeps zero

#### Scenario: A sparse dense grid refuses past the slot bound
- **WHEN** the caller derives a stacked bar over 400 categories and 300 groups
- **THEN** the render returns a `RenderProblem` that names the block id and the slot count

#### Scenario: An ordered line draws along its axis
- **WHEN** the caller derives a line whose `x` channel carries an `orderBy` that gives the axis B, C, A
- **THEN** the points of the line come in the order B, C, A

#### Scenario: A later series refuses an order
- **WHEN** the second series of a composition carries an `orderBy` on its `x` channel
- **THEN** the render returns a `RenderProblem` that names the block id and the series place

#### Scenario: Two color columns refuse
- **WHEN** two series of a composition name two different `color` columns
- **THEN** the render returns a `RenderProblem` that names the block id

#### Scenario: A dense interval scatter stays inline
- **WHEN** the caller renders a scatter with `low` and `high` channels whose option exceeds the inline bound
- **THEN** the option keeps its rows inline, and each interval draws

### Requirement: The named renderers of a custom series
A form that ECharts draws through a custom series MUST reach the page as a renderer name in the option, never as a function. The names are `interval`, `outline`, `cell-glyph`, and `stem`. Each item of such a series leads with its axis extent, and the series names those dimensions for the axis. A series that needs parameters beyond its items carries them as JSON in `itemPayload`.

Each renderer MUST have one function, in TypeScript, and no text copy of it. The draw module MUST register the function of each name with `echarts.registerCustomSeries` before a chart draws. The option keeps each name as a string, and the chart runtime finds the function in its registry.

#### Scenario: The option carries a name, not a function
- **WHEN** the caller derives a violin
- **THEN** the custom series carries the string `outline` as its renderer, and the JSON holds no function

#### Scenario: The export draws through the registry
- **WHEN** the export renders an option whose custom series names the `interval` renderer
- **THEN** the SVG holds the interval, and no step replaces the name with a function

#### Scenario: The custom series feeds the axis
- **WHEN** the caller renders a bar with an interval whose `high` bound passes the largest bar
- **THEN** the value axis of the SVG covers the bound, and the cap sits inside the plot

### Requirement: The registry of the figure modules
A chart type MUST derive through its figure module where one registers. The registry maps a chart type to its module, and the derivation asks the registry before every other path. A base type with no module MUST keep its fixed rule. A preset with no module MUST refuse, and the problem names the preset. This rule applies to each figure preset, and to the `volcano`, the `ma`, the `manhattan`, and the `km`. Each of these draws elements that no composition holds. The heatmap has no fixed rule beside its module, because no fixed rule draws its annotation strips. Thus a heatmap with no module refuses as a preset does.

A module MUST state the members of the block that it reads: the channels, the statistics, the track, the trees, and the focus. The derivation MUST refuse each other member before the module runs, and the problem names the member. A module is a pure function of the block, the rows, and its context, and its option holds no function.

The context MUST give the module the declarations of the bound table, the statistics, and the track. It MUST also give the tree of each axis and the page text size. Each statistic comes with its label, its value, and its shown text. The number helper formats the shown text in the kind of its locator column. The context MUST also give the composition machinery.

A chart type with no module MUST refuse the members of the canonical figures: `shape`, `p`, `censor`, `risk`, `hit`, `metric`, `tracks`, the statistics, the track, and the trees. The refusal names the chart types that read the member. A composition MUST refuse the statistics, the track, and the trees, because it draws one grid over one table. A value entry that lacks a statistic, the track, or a tree that the block declares MUST give a `missing-value` problem.

The layout discipline and the figure rules MUST apply to the option of a module, as to each other chart.

#### Scenario: A registered preset takes its module
- **WHEN** a module registers for the `volcano` type
- **THEN** the derivation draws the option of the module, and the layout discipline applies to it

#### Scenario: An unregistered volcano refuses
- **WHEN** no module registers for the `volcano` type
- **THEN** the render returns a `RenderProblem` that states that the `volcano` figure is not available yet

#### Scenario: A figure preset with no module refuses
- **WHEN** the caller derives a `pca` chart and no module registers for it
- **THEN** the render returns a `RenderProblem` that states that the `pca` figure is not available yet

#### Scenario: A module refuses a member that it does not read
- **WHEN** a module reads `x` and `y`, and the block names a `group` channel
- **THEN** the render returns a `RenderProblem` that names the chart type and the `group` channel

#### Scenario: A channel of the canonical figures refuses on a base type
- **WHEN** the caller derives a line with a `shape` channel
- **THEN** the render returns a `RenderProblem` that names the `shape` channel, and the `pca` and `scatter` charts

#### Scenario: A statistic reaches the module with its shown text
- **WHEN** a module reads the statistics, and a statistic of a p-value column resolves to `0.00123`
- **THEN** the context gives the statistic with the label of the block and the shown text `1.2 × 10⁻³`

#### Scenario: A composition refuses the statistics
- **WHEN** a composition block carries one statistic
- **THEN** the render returns a `RenderProblem` that states that a composition reads no statistics

#### Scenario: A tree reaches the module with its columns
- **WHEN** a module reads the trees, and the block binds a tree on each axis
- **THEN** the context gives the rows of each tree with its parent, child, and height columns

#### Scenario: A tree refuses on a chart that draws none
- **WHEN** the caller derives a bar with a tree of `x`
- **THEN** the render returns a `RenderProblem` that names the tree and the `heatmap` chart

### Requirement: The volcano plot figure
A `volcano` chart MUST draw the volcano figure of DESeq2 papers and of EnhancedVolcano. The figure reads the `x` channel for the effect, the `y` channel for the p-value, the optional `label` channel, and the thresholds. The figure applies `neg_log10` to the p-value.

- The figure splits the rows into three categories at the thresholds: down, up, and not significant. The thresholds default to `0.05` and `1`. The guide lines read the same two values, thus the split lands on the lines.
- The null points draw under the signal points, in the muted gray and smaller. The down points take the blue of the palette, and the up points take its vermilion.
- The legend names each category with the count of its points, for example `Up (118)`.
- The ten most significant signal points that carry a name show the text of the `label` column. The derivation places each name, and a thin leader line joins the name to its point. A name tries the right side, the left side, and the top of its point, then one line further away at each step.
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
- The label of the p guide prints the threshold as a p-value column prints it, as a power of ten, for example `p 1 × 10⁻⁷`.

The figure computes these summaries from the rows:

- The count of each category: the count of the rows that the split puts in it.
- The labeled rows: the signal rows with a name, in the order of the p-value, at most ten. A stored zero comes first. A tie keeps the order of the rows.
- The place of each name in each frame: the first free place in the order of the sides and the steps, in the order of the labeled rows.

The figure MUST refuse a block with no `x` channel or no `y` channel, and a `group` channel. The problem names the channel.

#### Scenario: The null points draw under the signal points
- **WHEN** the caller derives a `volcano` over the pasilla table
- **THEN** the null series is gray, its points are smaller, and it draws under the down series and the up series

#### Scenario: The legend counts each category
- **WHEN** the table holds 107 down rows, 118 up rows, 8,541 null rows, and some rows with no p-value
- **THEN** the legend reads `Down (107)`, `Up (118)`, and `Not significant (8,541)`

#### Scenario: Ten signal points show their names
- **WHEN** the most significant signal row carries no name, and the eleventh signal row carries a name
- **THEN** the ten signal rows after the first show their names, and the null rows show none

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

#### Scenario: The p guide prints a power of ten
- **WHEN** the block declares the significance threshold 1e-7
- **THEN** the label of the p guide reads `p 1 × 10⁻⁷`, and the default guide reads `p 0.05`

#### Scenario: The effect axis is symmetric
- **WHEN** the largest effect is 5.93
- **THEN** the effect axis spans from −6 to 6

### Requirement: The QQ plot figure
A `qq` chart MUST draw the QQ figure of a GWAS, as qqman and the GWAS quality-control tools draw it. The figure reads the `x` channel for the expected −log10(p) and the `y` channel for the observed −log10(p). It also reads the optional `low` and `high` channels, and the statistics.

- The points draw small, in the ink of the page.
- The band between `low` and `high` draws in a light gray under the points.
- An identity line runs from zero to the largest expected value.
- Each axis has its own range from zero, as in qqman. The x axis ends at the round number at or past the largest expected value.
- The y axis ends at the round number at or past the largest observed value, the largest expected value, and the largest upper bound.
- The statistics print at the top left of the plot, for example `λ = 1.11`.
- Where the `y` channel applies `neg_log10` to a p column, a stored p-value of 0 draws an upward triangle at the largest finite observed value.
- No legend draws.

The figure computes one summary: the band reads at most 400 rows, spaced along the x axis. A band of 400 rows or fewer keeps each row. A longer band keeps the first row and the last row. Between them, a kept row sits one step or more past the kept row before it. It also sits one step or more before the last row. One step is the span over 399. Each vertex of the band is one row of the table.

The band draws after the points.

The figure MUST refuse a block with no `x` channel or no `y` channel. The problem names the channel.

#### Scenario: The band draws under the points
- **WHEN** the caller derives a `qq` with `low` and `high`
- **THEN** two stacked line series after the points fill the band in a light gray, under the points

#### Scenario: Each axis has its own range
- **WHEN** the largest observed value is 19.3, and the largest expected value is 6.41
- **THEN** the x axis spans from 0 to 8, the y axis spans from 0 to 20, and the identity line runs from 0 to 6.41

#### Scenario: The statistic prints at the top left
- **WHEN** the block binds the statistic `λ` to a cell that holds 1.1116
- **THEN** the top left of the plot prints `λ = 1.11`

#### Scenario: A long band keeps at most 400 rows
- **WHEN** the table holds 4,002 rows with both bounds, spaced evenly from 0 to 400
- **THEN** the band holds 400 rows or fewer, and it starts at 0 and ends at 400

### Requirement: The dot plot figure of terms
A `dotplot` chart MUST draw the marker dot plot of a single-cell study and the enrichment dot plot of a gene-set test. The figure reads the `y` channel for the categories, and the `x` channel for categories or values. It reads a `size` channel, a `color` channel, or both, and the optional `label` channel.

- The y axis lists the categories top-down, in the order of the `orderBy` of the `y` channel, or in the order of the rows.
- The x axis draws categories where its column holds text, and values where it holds numbers. A value axis keeps room at each end, thus the largest dot stays inside the plot.
- The color scale is sequential over the drawn color values. Its title and its two ends print as text, and the number helper formats each end.
- A size legend draws three reference circles with their values: the smallest size, the middle of the range, and the largest size.
- A y category of more than 30 characters wraps at its spaces into lines of 30 characters. A term keeps two lines at most, and a longer term ends its second line with an ellipsis. Each term takes two lines and a gap, thus two terms never touch. A plot of many terms states a taller chart body.
- A transformed color or size titles its scale with the transform, for example `−log10(adjusted p)`, and its ends print as plain numbers.
- The figure moves each dot onto the place of its category, and the page does not do this move. Thus the rows of a dot plot stay inline whatever their count.

The figure computes these summaries: the two ends of the color scale over the drawn values, and the middle of the size range.

The figure MUST refuse a block with neither a `size` channel nor a `color` channel, and a transform on the `y` channel.

#### Scenario: The marker dot plot lists the clusters top-down
- **WHEN** the caller derives a `dotplot` of the PBMC 3k markers
- **THEN** the y axis lists the clusters from the top in the order of the rows, and the x axis lists the genes

#### Scenario: The size legend shows three circles
- **WHEN** the fraction of expressing cells runs from 0.0472 to 1
- **THEN** the size legend shows three circles with the values `0.0472`, `0.524`, and `1`

#### Scenario: The color scale is sequential with formatted ends
- **WHEN** the scaled mean expression runs from 0 to 1
- **THEN** the color scale takes the sequential ramp, and it prints `1` and `0` at its ends

#### Scenario: The enrichment dot plot orders the terms by their ratio
- **WHEN** the `y` channel orders the GO terms by the gene ratio, from the largest
- **THEN** the term with the largest ratio draws at the top

#### Scenario: A long term ends with an ellipsis
- **WHEN** a term reads `regulation of intracellular signal transduction pathway of the embryonic tracheal system (GO:1902531)`
- **THEN** the y label reads `regulation of intracellular` on the first line and `signal transduction pathway…` on the second line

#### Scenario: A dot plot with no size and no color refuses
- **WHEN** the block names neither a `size` channel nor a `color` channel
- **THEN** the render returns a `RenderProblem` that names the two channels

### Requirement: The regional association plot figure
A `locuszoom` chart MUST draw the regional association plot of LocusZoom. The figure reads these channels:

- `x`: the position in base pairs on one chromosome.
- `y`: the p-value. The figure applies `neg_log10` to it.
- `color`: the r² of each variant with the lead variant.
- `label`: the name of each variant. This channel is optional.
- `metric`: the recombination rate in cM/Mb. This channel is optional.
- `group`: the chromosome of each row. This channel is optional.
- `track`: the genes of the region. The track is optional.

The figure draws these elements:

- Each point takes the color of its r² bin: navy for 0 to 0.2, sky blue for 0.2 to 0.4, green for 0.4 to 0.6, orange for 0.6 to 0.8, and red for 0.8 to 1. A bin holds its lower end, and the highest bin also holds 1. A point with a higher r² draws on top.
- A point with no r² draws in gray under the colored points.
- One legend over the plot gives the title `r²`, the five bins, and the gray entry `No r²`. A click on the legend hides no point. Each export keeps the icons of the legend at their size.
- The lead variant draws as a purple diamond over its point, and its name sits on top of the diamond.
- The recombination rate draws as a blue line on a right axis, from the rows in position order. The right axis starts at 0, and it ends at the round number at or past the largest rate. Its title is the declared label of the column, else `Recombination rate (cM/Mb)`.
- A guide line marks the genome-wide threshold 5e-8. The p axis starts at 0, and it holds the guide line and the lead.
- The label `p 5 × 10⁻⁸` of the guide line sits over the line, inside the plot. It starts at the first free spot from the left end. In a free spot, no variant and no part of the recombination line meets the box of the label. Thus the label stays clear of the right axis and of the recombination line.
- If no spot is free, the label starts at the first spot where the fewest marks meet its box. A halo of the page color around each letter keeps the label clear of those marks.
- The position axis reads in megabases. The chart runtime takes no function in the option. Thus the axis hides its own labels, and a series of named points prints each tick name.
- The axis ends at the smallest and the largest position. The tick step is the smallest round step that gives 5 steps or fewer across them. A tick sits at each multiple of the step. Each tick name has the decimals of the step, for example `54.0` for a step of 0.1 Mb.
- The title of the position axis is the declared label of the column with the unit `(Mb)`. A declared unit in parentheses changes to `(Mb)`. With no label, the title names the chromosome of the `group` column, for example `Position on chr16 (Mb)`. With no chromosome, the title is `Position (Mb)`.
- Each gene of the track draws as a line under the plot, with its name in italics under the line. The window clips each gene, and a gene outside the window draws nothing. The name of a gene stays inside the window.
- The track gives no strand column to the figure, thus a gene draws no strand arrow.
- A stored p-value of 0 draws an upward triangle, as the Manhattan figure draws it. The triangle takes the color of its r² bin.

The figure computes these summaries from the rows:

- The lead variant: the row with the largest −log10 p. A stored zero is the largest. A tie keeps the row at the smaller position, then the first row.
- The window: the smallest and the largest position, and the tick step.
- The start of the guide label. The box of the label reads the single-column export, because there the label takes the largest share of the plot. Thus a spot that is free at that size is free at each size.
- The lane of each gene. The genes take the lanes in the order of their starts. A gene takes the first lane where its line and its name overlap no earlier gene. The width of a name is its width at the single-column export. A band of more than 3 lanes makes the chart body taller.

The figure MUST refuse each of these faults, and the problem names the cause:

- a block with no `x`, `y`, or `color` channel
- a transform or an order on the `x`, `color`, `metric`, or `group` channel
- a position that is not a number. The problem names the row and the cell.
- a `group` column with 2 chromosomes or more. The problem names 2 of them.
- an r² less than 0 or more than 1. The problem names the row and the value.
- a track that does not hold a named column

#### Scenario: The points take the LD bins
- **WHEN** the caller derives a `locuszoom` whose rows hold the r² values 0.05, 0.3, 0.5, 0.7, and 0.93
- **THEN** the legend gives the five bins from red to navy and the gray entry `No r²`
- **AND** each point takes the color of its bin

#### Scenario: A variant with no r² draws gray
- **WHEN** a variant holds a p-value and an empty r² cell
- **THEN** the variant draws in gray under the colored points

#### Scenario: The lead variant is a purple diamond
- **WHEN** the variant `rs1558902` holds the smallest p-value of the rows
- **THEN** a purple diamond draws at its point, and the name `rs1558902` sits on top of it

#### Scenario: The recombination line reads the right axis
- **WHEN** the rows hold the rates 0.1 to 31 cM/Mb in no order of position
- **THEN** a blue line joins the rates in position order on a right axis from 0 to 40

#### Scenario: The position axis reads in megabases
- **WHEN** the positions of chromosome 16 run from 53,650,000 to 54,080,000
- **THEN** the axis runs from 53.65 to 54.08 Mb, with the tick names `53.7`, `53.8`, `53.9`, and `54.0`
- **AND** the axis title is `Position on chr16 (Mb)`

#### Scenario: The genes take lanes that do not overlap
- **WHEN** the track holds `RPGRIP1L` and `MIR1972`, whose spans overlap, and `AKTIP` outside the window
- **THEN** `RPGRIP1L` and `MIR1972` draw in two lanes
- **AND** `AKTIP` draws nothing

#### Scenario: The guide label starts at the left end
- **WHEN** no variant and no part of the recombination line meets the box of the label at the left end
- **THEN** the label `p 5 × 10⁻⁸` sits over the guide line at the left end of the plot, far from the right axis

#### Scenario: The guide label moves past the recombination line
- **WHEN** the recombination line crosses the box of the label in the first 200 kb of the window
- **THEN** the label starts after those 200 kb

#### Scenario: The guide label takes the spot of the fewest crossings
- **WHEN** the recombination line crosses the box of the label at each spot of the window
- **THEN** the label starts at the first spot of the fewest crossings, and a halo of the page color surrounds each letter

#### Scenario: Two chromosomes refuse
- **WHEN** the `group` column holds `16` and `17`
- **THEN** the render returns a `RenderProblem` that names the two chromosomes

#### Scenario: An r² outside 0 to 1 refuses
- **WHEN** row 9 holds the r² 1.2
- **THEN** the render returns a `RenderProblem` that names the row and the value

### Requirement: A chart draws to a publication SVG
The harness MUST draw a chart to SVG through the server-side render of the chart runtime, at a box that the caller names: the page box, the single column of 89 mm, the double column of 183 mm, or the 16:9 slide. Each SVG renders the option of the view in the theme and at the text size of its box. It holds no toolbox, no tooltip, and no animation. A column SVG states its size in millimeters, and the view box keeps the pixel space. The bytes MUST be deterministic: two draws of one option give one byte sequence.

A chart body taller than the default body of 400 px MUST grow the height of each column box in the same ratio. The column keeps its width. The height stops at 170 mm, the full page depth of the Nature guide. The slide keeps its 16:9 box.

The export MUST scale each text of the figure to the text size of the box. This includes the text of each child of a graphic group, for example the size legend. The panels of a facet end over the band of a bottom legend, and the band holds the legend lines that the box width gives. The x title of the facet sits on that band.

#### Scenario: A taller body grows the column height
- **WHEN** the caller draws a facet of two panel rows, with a body of 760 px, at the single column
- **THEN** the SVG states a height of 127 mm

#### Scenario: The size legend prints at the export text size
- **WHEN** the export draws a dot plot with a size legend at the single column
- **THEN** the title and the values of the size legend read at 9.33 px

#### Scenario: A facet legend of three lines keeps its band
- **WHEN** the export draws a facet of two panels with a legend of eight cell types at the single column
- **THEN** the legend wraps into three lines, and the panels and the x title end over the band of those lines

#### Scenario: A jittered chart exports the same bytes
- **WHEN** the caller draws a box whose categories each hold 200 tied values two times
- **THEN** the two SVG texts are equal

#### Scenario: The root states the column size
- **WHEN** the caller inspects the single-column SVG
- **THEN** the root element carries a width of `89mm` and a height of `67mm`, and the view box is 336 by 253

## MODIFIED Requirements

### Requirement: A pure and deterministic render function
The renderer MUST turn a report view into one HTML string. It MUST read no file, write no file, and use no clock, no random value, and no locale formatting. The same view MUST give the same bytes.

#### Scenario: The same inputs give the same bytes
- **WHEN** the caller renders the same view two times
- **THEN** the two HTML strings are identical byte for byte

#### Scenario: The render needs only in-memory inputs
- **WHEN** the caller renders a view built in memory
- **THEN** the render completes with no directory and no file on disk

### Requirement: The value-map contract
The build of the report view MUST take the values keyed by block id, as a closed union: a scalar, a table, a figure source string, and a citation echo. The caller adapts each `ResolvedValue`, and the caller computes the figure source. A claim MUST take no value entry, because a claim renders from its references alone.

#### Scenario: A missing value is a typed problem
- **WHEN** the caller builds the view of a document with a metric block and no value entry for it
- **THEN** the build returns a `RenderProblem` that names the block id, and no view

#### Scenario: A wrong value shape is a typed problem
- **WHEN** the caller builds the view of a chart block whose value entry is a scalar
- **THEN** the build returns a `RenderProblem` that names the block id and the expected shape

#### Scenario: The problems collect
- **WHEN** two blocks lack their value entries
- **THEN** the build returns both problems in one result

### Requirement: The chart option derives, and the layout discipline applies
The renderer MUST derive the ECharts option object from the chart type, the encoding, and the resolved rows. The derived option MUST pass through `normalizeEchartSpec` before it goes into the view.

The derived option MUST carry no toolbox. The derivation removes the toolbox that the layout discipline injects, and each other rule of the discipline stays. An app that shows a toolbox adds its own.

#### Scenario: A bar chart derives its axes from the encoding
- **WHEN** the caller renders a bar chart with `x` and `y` in the encoding and resolved rows
- **THEN** the option holds the category axis from `x` and the values from `y`

#### Scenario: The normalize discipline applies
- **WHEN** the caller renders a chart block
- **THEN** the option carries the normalized layout, and it carries no in-spec title

#### Scenario: The report chart carries no toolbox
- **WHEN** the caller derives a chart block
- **THEN** the derived option holds no toolbox member, and the legend and the axis rules of the discipline stay

### Requirement: The composition derivation
The renderer MUST derive one option from a chart composition: one runtime series for each declared series, over the resolved rows of the one bound table. A transform applies per row, and `rank` ranks the column deterministically with shared ranks on ties. The label column rides each data item, and a static template formatter shows the name with the values. A reference line and a reference band derive as static mark members. Point labels show on the declared top-N subset alone. The label flags MUST survive a series split: when a group channel or a preset classification splits the rows, each flagged row carries its label in the series that holds it. An axis title replaces the raw column name where the author gives one, and a `log` scale maps onto the static axis type.

A dense figure module MUST build its points through the composition, with the semantic axis titles of its preset and its per-row classification. No preset expands into a composition in place of its module. The `volcano` module MUST classify each row against its thresholds, per row and with no aggregate. It emits three series: the two signal categories on the palette, and the null category on the muted chart color by construction. The classification and the guide lines MUST read one threshold pair, thus the color split always lands on the lines. Declared thresholds on the block replace the preset constants, and the defaults stay as they are.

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

### Requirement: The embedding figure
An `embedding` chart MUST draw the embedding of cells, as the scanpy `pl.umap` and the Seurat `DimPlot` draw it. The figure reads the `x` and `y` channels for two dimensions of a UMAP or a t-SNE. It reads one of `group` and `color`, and the optional `facet` and `label` channels.

- The axes hide their lines, their ticks, and their labels. A small key at the bottom left corner of the first panel names the two dimensions.
- One unit on x equals one unit on y, by the layout of one unit.
- The point size follows the cell count by the scanpy rule. The area of a point is 120000 / n square points, and the diameter is bounded from 1 to 6 pixels. The points draw with a light opacity.
- With `group`, each category name draws on the data in the ink with a white outline, and no legend draws. More than eight categories take the wide palette.
- With `color`, a zero draws in a light gray ground, and the scale clips at the 99th percentile. A value past the percentile draws in the top color, and the high values draw on top.
- A column that crosses zero takes the diverging scale, symmetric at the 99th percentile of the absolute values, and no ground.
- With `facet`, each value draws one square panel, and the panels share one range. Each panel shows its name over its square.

The figure computes these summaries:

- the cell count, which sets the point size.
- the median x and the median y of the cells of each category in each panel, where the name of the category draws.
- the 99th percentile of the color values, as the linear quantile of type 7.

A name that covers the name of a larger category moves along y by whole lines.

The points build through the composition machinery. The category names draw as a small series after the points.

The figure MUST refuse a block that names neither `group` nor `color`, and a block that names both. The problem names the two channels.

#### Scenario: The axes hide and the key names the dimensions
- **WHEN** the caller derives an `embedding` over the PBMC 3k cells
- **THEN** each axis hides its line, its ticks, and its labels, and the key names `UMAP_1` and `UMAP_2` at the bottom left corner

#### Scenario: The point size follows the cell count
- **WHEN** the table holds 2,638 cells, and a second table holds 20,000 cells
- **THEN** the points of the first table are 6 pixels, and the points of the second table are 3.7 pixels

#### Scenario: Each category name sits at the median of its cells
- **WHEN** the caller derives an `embedding` with a `group` channel
- **THEN** a series after the points names each category at the median x and the median y of its cells, and no legend draws

#### Scenario: A zero draws in the ground
- **WHEN** the caller derives an `embedding` with a `color` channel whose column holds zeros
- **THEN** the scale starts at zero, a zero lies outside its selected range, and the ground color draws it

#### Scenario: The scale clips at the 99th percentile
- **WHEN** the color values run past their 99th percentile
- **THEN** the top of the scale is that percentile, and a value past it draws in the top color

#### Scenario: The high values draw on top
- **WHEN** the caller derives an `embedding` with a `color` channel
- **THEN** each series lists its points in the ascending order of the color

#### Scenario: A facet draws one square for each condition
- **WHEN** the caller derives an `embedding` of the Kang cells with a `facet` channel on the condition
- **THEN** the option holds two square grids of one size with one shared range, and each panel shows the name of its condition

## REMOVED Requirements

### Requirement: The table grid
**Reason**: The harness serves no interactive page. An app builds this control from the report view.
**Migration**: Read the rows and the columns of the table from the report view.

### Requirement: The table data rides a data-script asset
**Reason**: The view holds the rows.
**Migration**: Read the report view.

### Requirement: Each grounded block carries its lineage keys in the DOM
**Reason**: The file holds no script that reads them.
**Migration**: Read `markers` and `sources` of the report view.

### Requirement: The lineage library is a page asset
**Reason**: The file holds no script.
**Migration**: None.

### Requirement: The lineage popover
**Reason**: The harness serves no interactive page. An app builds this control from the report view.
**Migration**: Read `sources` of the report view. An app that shows the full chain reads the provenance document of the analysis.

### Requirement: The page signals readiness after each chart draws in full
**Reason**: No capture reads the page.
**Migration**: None.

### Requirement: The toolbox of a page chart
**Reason**: The harness serves no interactive page. An app builds this control from the report view.
**Migration**: Add a toolbox to the option of the view.

### Requirement: The zoom of a page chart
**Reason**: The harness serves no interactive page. An app builds this control from the report view.
**Migration**: Use the zoom of the chart runtime.

### Requirement: The download menu of a chart
**Reason**: The harness serves no interactive page. An app builds this control from the report view.
**Migration**: Draw the option at a box of `CHART_EXPORT_SIZES`.

### Requirement: The hybrid SVG of a dense chart
**Reason**: The view thins a dense chart, and the HTML file shows it as a picture.
**Migration**: None.

### Requirement: Each rendered block carries its block mark
**Reason**: No capture and no selection relay reads the mark.
**Migration**: None.

### Requirement: A rendered form for each block kind
**Reason**: A part of it no longer holds. The requirement "A static form for each block kind" takes its place.
**Migration**: Refer to the new requirement.

### Requirement: The page navigation
**Reason**: A part of it no longer holds. The requirement "The navigation of the file" takes its place.
**Migration**: Refer to the new requirement.

### Requirement: The page stands alone
**Reason**: A part of it no longer holds. The requirement "The file stands alone" takes its place.
**Migration**: Refer to the new requirement.

### Requirement: The wide grammar derives
**Reason**: A part of it no longer holds. The requirement "The wide chart grammar derives" takes its place.
**Migration**: Refer to the new requirement.

### Requirement: The named renderers
**Reason**: A part of it no longer holds. The requirement "The named renderers of a custom series" takes its place.
**Migration**: Refer to the new requirement.

### Requirement: The figure registry
**Reason**: A part of it no longer holds. The requirement "The registry of the figure modules" takes its place.
**Migration**: Refer to the new requirement.

### Requirement: The volcano figure
**Reason**: A part of it no longer holds. The requirement "The volcano plot figure" takes its place.
**Migration**: Refer to the new requirement.

### Requirement: The QQ figure
**Reason**: A part of it no longer holds. The requirement "The QQ plot figure" takes its place.
**Migration**: Refer to the new requirement.

### Requirement: The dot plot figure
**Reason**: A part of it no longer holds. The requirement "The dot plot figure of terms" takes its place.
**Migration**: Refer to the new requirement.

### Requirement: The regional association figure
**Reason**: A part of it no longer holds. The requirement "The regional association plot figure" takes its place.
**Migration**: Refer to the new requirement.

### Requirement: The chart exports as a publication file
**Reason**: A part of it no longer holds. The requirement "A chart draws to a publication SVG" takes its place.
**Migration**: Refer to the new requirement.
